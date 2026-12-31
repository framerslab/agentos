/**
 * @file ProvenanceStorageHooks.test.ts
 * @description Tests for storage policy enforcement hooks.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createProvenanceHooks } from '../enforcement/ProvenanceStorageHooks.js';
import { ProvenanceViolationError } from '../types.js';
import type { ProvenanceSystemConfig } from '../types.js';
import { profiles } from '../config/PolicyProfiles.js';

describe('ProvenanceStorageHooks', () => {
  const makeContext = (statement: string, tables?: string[]) => ({
    operation: 'run' as const,
    statement,
    affectedTables: tables,
    operationId: 'op-1',
    startTime: Date.now(),
  });

  it.each([
    ['ON CONFLICT DO UPDATE SET text = ?', true],
    ['on conflict (id)\r\n  do\tupdate set text = ?', true],
    ['ON CONFLICT (id) DO NOTHING', false],
    ['DO UPDATE ON CONFLICT', false],
  ])('takes an insert with %j for an update: %s', async (tail, refused) => {
    const hooks = createProvenanceHooks(profiles.sealedAutonomous());
    const ctx = makeContext(`INSERT INTO messages VALUES (?) ${tail}`);
    const write = hooks.onBeforeWrite!(ctx);
    if (refused) await expect(write).rejects.toThrow(ProvenanceViolationError);
    else await expect(write).resolves.toBe(ctx);
  });

  it('reads repeated conflict markers in one statement', async () => {
    const hooks = createProvenanceHooks(profiles.sealedAutonomous());
    const insert = makeContext('INSERT INTO messages VALUES (?) ' + 'ON CONFLICT '.repeat(17_000));
    const start = performance.now();
    await hooks.onBeforeWrite!(insert);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  describe('sealed mode', () => {
    let hooks: ReturnType<typeof createProvenanceHooks>;

    beforeEach(() => {
      const config = profiles.sealedAutonomous();
      hooks = createProvenanceHooks(config);
    });

    it.each([
      ['-- edit\nUPDATE conversations SET title = ?', 'UPDATE'],
      ['UPDATE /* edit */ "conversations" SET title = ?', 'UPDATE'],
      ['UPDATE [conversations] SET title = ?', 'UPDATE'],
      ['UPDATE main.conversations SET title = ?', 'UPDATE'],
      ['UPDATE "main" . `conversations` SET title = ?', 'UPDATE'],
      ['uPdAtE Conversations SET title = ?', 'UPDATE'],
      ['UPDATE OR IGNORE conversations SET title = ?', 'UPDATE'],
      ['UPDATE ONLY conversations SET title = ?', 'UPDATE'],
      ['DELETE /* old */ FROM ONLY conversations', 'DELETE'],
      ['TRUNCATE conversations', 'DELETE'],
      ['TRUNCATE TABLE ONLY public."conversations"', 'DELETE'],
      ['MERGE INTO conversations c USING edits e ON c.id = e.id WHEN MATCHED THEN DELETE', 'UPDATE'],
      ['REPLACE INTO conversations(id) VALUES (?)', 'INSERT'],
      ['INSERT OR /* edit */ REPLACE INTO conversations VALUES (?)', 'INSERT'],
      ['INSERT INTO conversations(id) VALUES (?) ON /* key */ CONFLICT(id) DO -- edit\nUPDATE SET title = ?', 'INSERT'],
      ['WITH ids AS (SELECT id FROM edits) DELETE FROM conversations WHERE id IN (SELECT id FROM ids)', 'DELETE'],
      ['WITH gone AS (DELETE FROM conversations RETURNING id) SELECT * FROM gone', 'DELETE'],
      ['WITH added AS (INSERT INTO messages VALUES (?) RETURNING id) UPDATE conversations SET title = ?', 'UPDATE'],
    ])('refuses %s (%s)', async (statement, operation) => {
      await expect(hooks.onBeforeWrite!(makeContext(statement))).rejects.toMatchObject({
        code: 'SEALED_MUTATION_BLOCKED',
        operation,
        table: expect.stringMatching(/^conversations$/i),
      });
    });

    it.each([
      'INSERT INTO conversations VALUES (?) ON CONFLICT DO NOTHING',
      'INSERT OR IGNORE INTO conversations VALUES (?)',
      "INSERT INTO conversations VALUES ('ON CONFLICT DO UPDATE')",
      'INSERT INTO conversations VALUES (?) /* ON CONFLICT DO UPDATE */',
      'INSERT INTO conversations VALUES ($text$ON CONFLICT DO UPDATE$text$)',
      'UPDATE edits SET title = (SELECT title FROM conversations WHERE id = ?)',
      'SELECT * FROM conversations FOR UPDATE',
      'WITH ids AS (SELECT id FROM conversations FOR UPDATE) SELECT * FROM ids',
      `WITH added AS (INSERT INTO conversations VALUES (1) RETURNING id)
        INSERT INTO edits SELECT id FROM added ON CONFLICT (id) DO UPDATE SET title = 'new'`,
    ])('allows %s', async (statement) => {
      const ctx = makeContext(statement);
      await expect(hooks.onBeforeWrite!(ctx)).resolves.toBe(ctx);
    });

    it('reads nested comments on PostgreSQL', async () => {
      const ctx = makeContext('/* edit /* one */ row */ UPDATE conversations SET title = $1');
      await expect(hooks.onBeforeWrite!({ ...ctx, adapterKind: 'postgres' })).rejects.toThrow(ProvenanceViolationError);
    });

    it('should allow INSERT operations', async () => {
      const ctx = makeContext('INSERT INTO messages (id, text) VALUES (?, ?)');
      const result = await hooks.onBeforeWrite!(ctx);
      expect(result).toBe(ctx);
    });

    it('should block UPDATE operations on protected tables', async () => {
      const ctx = makeContext('UPDATE messages SET text = ? WHERE id = ?');
      await expect(hooks.onBeforeWrite!(ctx)).rejects.toThrow(ProvenanceViolationError);
    });

    it('should block DELETE operations on protected tables', async () => {
      const ctx = makeContext('DELETE FROM messages WHERE id = ?');
      await expect(hooks.onBeforeWrite!(ctx)).rejects.toThrow(ProvenanceViolationError);
    });

    it('should allow schema operations', async () => {
      const createCtx = makeContext('CREATE TABLE test (id TEXT)');
      const result = await hooks.onBeforeWrite!(createCtx);
      expect(result).toBe(createCtx);
    });

    it('should allow operations on provenance tables', async () => {
      const ctx = makeContext('UPDATE signed_events SET anchor_id = ?');
      const result = await hooks.onBeforeWrite!(ctx);
      expect(result).toBe(ctx);
    });

    it('should allow operations on exempt tables', async () => {
      const config: ProvenanceSystemConfig = {
        ...profiles.sealedAutonomous(),
        storagePolicy: {
          mode: 'sealed',
          exemptTables: ['Cache_Table'],
        },
      };
      const sealedHooks = createProvenanceHooks(config);
      const ctx = makeContext('UPDATE cache_table SET value = ?', ['cache_table']);
      const result = await sealedHooks.onBeforeWrite!(ctx);
      expect(result).toBe(ctx);
    });

    it('should include error code in ProvenanceViolationError', async () => {
      const ctx = makeContext('DELETE FROM messages WHERE id = ?');
      try {
        await hooks.onBeforeWrite!(ctx);
        expect.fail('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(ProvenanceViolationError);
        expect((e as ProvenanceViolationError).code).toBe('SEALED_MUTATION_BLOCKED');
      }
    });
  });

  describe('revisioned mode', () => {
    const managed = (protectedTables: string[]) => {
      const config = profiles.revisionedVerified();
      config.storagePolicy.protectedTables = protectedTables;
      const captureRevision = vi.fn();
      const createTombstone = vi.fn();
      const hooks = createProvenanceHooks(config, undefined, { captureRevision } as any, { createTombstone } as any);
      return { hooks, captureRevision, createTombstone };
    };

    it.each<[string, unknown[], unknown[][]]>([
      ['UPDATE archive.conversations SET title = ? WHERE id = ?', ['new', 1], [['archive.conversations', 'id = ?', [1]]]],
      ['UPDATE ONLY public . "Conversations" SET title = ? WHERE id = ?', ['new', 1], [['public."Conversations"', 'id = ?', [1]]]],
      [`WITH edits AS (DELETE FROM drafts WHERE id = ? RETURNING id)
        UPDATE conversations SET title = ? WHERE id = ?`, [7, 'new', 1], [['conversations', 'id = ?', [1]]]],
      [`WITH closed AS (UPDATE conversations SET open = $2 WHERE id = $1 RETURNING id)
        SELECT * FROM closed WHERE id > $3`, [1, false, 0], [['conversations', 'id = $1', [1]]]],
      [`WITH closed AS (UPDATE conversations SET open = ? WHERE id = ? RETURNING id)
        UPDATE messages SET open = ? WHERE thread = ?`, [0, 1, 0, 2], [['conversations', 'id = ?', [1]], ['messages', 'thread = ?', [2]]]],
    ])('keeps the rows of each update in %s', async (statement, parameters, captured) => {
      const { hooks, captureRevision } = managed(['conversations', 'messages']);
      const ctx = { ...makeContext(statement), parameters };
      await expect(hooks.onBeforeWrite!(ctx)).resolves.toBe(ctx);
      expect(captureRevision.mock.calls).toEqual(captured);
    });

    it('stops a statement that deletes in a WITH, and marks the rows it names', async () => {
      const { hooks, captureRevision, createTombstone } = managed(['conversations', 'messages']);
      const ctx = makeContext(`WITH gone AS (DELETE FROM conversations WHERE id = ? RETURNING id)
        UPDATE messages SET thread = NULL WHERE thread = ?`);
      await expect(hooks.onBeforeWrite!({ ...ctx, parameters: [1, 2] })).resolves.toBeUndefined();
      expect(createTombstone.mock.calls).toEqual([['conversations', 'id = ?', [1]]]);
      expect(captureRevision).not.toHaveBeenCalled();
    });

    it('should allow INSERT operations', async () => {
      const config = profiles.revisionedVerified();
      const hooks = createProvenanceHooks(config);
      const ctx = makeContext('INSERT INTO messages (id, text) VALUES (?, ?)');
      const result = await hooks.onBeforeWrite!(ctx);
      expect(result).toBe(ctx);
    });

    it('should allow UPDATE operations (after capturing revision)', async () => {
      const mockRevisionManager = {
        captureRevision: vi.fn().mockResolvedValue([]),
      };
      const config = profiles.revisionedVerified();
      const hooks = createProvenanceHooks(config, undefined, mockRevisionManager as any);

      const ctx = makeContext('UPDATE messages SET text = ? WHERE id = ?', ['messages']);
      const result = await hooks.onBeforeWrite!(ctx);
      expect(result).toBe(ctx);
      expect(mockRevisionManager.captureRevision).toHaveBeenCalled();
    });

    it('should abort DELETE and create tombstone', async () => {
      const mockTombstoneManager = {
        createTombstone: vi.fn().mockResolvedValue([]),
      };
      const config = profiles.revisionedVerified();
      const hooks = createProvenanceHooks(config, undefined, undefined, mockTombstoneManager as any);

      const ctx = makeContext('DELETE FROM messages WHERE id = ?', ['messages']);
      const result = await hooks.onBeforeWrite!(ctx);
      expect(result).toBeUndefined(); // Aborts the DELETE
      expect(mockTombstoneManager.createTombstone).toHaveBeenCalled();
    });
  });

  describe('mutable mode', () => {
    it('should allow all operations', async () => {
      const config = profiles.mutableDev();
      const hooks = createProvenanceHooks(config);

      const insertCtx = makeContext('INSERT INTO messages VALUES (?)');
      const updateCtx = makeContext('UPDATE messages SET text = ?');
      const deleteCtx = makeContext('DELETE FROM messages WHERE id = ?');

      expect(await hooks.onBeforeWrite!(insertCtx)).toBe(insertCtx);
      expect(await hooks.onBeforeWrite!(updateCtx)).toBe(updateCtx);
      expect(await hooks.onBeforeWrite!(deleteCtx)).toBe(deleteCtx);
    });
  });

  describe('onAfterWrite', () => {
    it('records the first protected write in statement order', async () => {
      const ledger = { appendEvent: vi.fn() };
      const hooks = createProvenanceHooks(profiles.sealedAutonomous(), ledger as any);
      const ctx = makeContext(`WITH edits AS (DELETE FROM drafts RETURNING id),
        added AS (INSERT INTO conversations SELECT id FROM edits RETURNING id)
        INSERT INTO messages SELECT id FROM added`);
      await hooks.onAfterWrite!(ctx, { changes: 1 });
      expect(ledger.appendEvent).toHaveBeenCalledTimes(1);
      expect(ledger.appendEvent).toHaveBeenCalledWith(
        'conversation.created',
        expect.objectContaining({ table: 'conversations', operation: 'INSERT' }),
      );
    });

    it('records a write on a table the policy leaves alone, and none on its own', async () => {
      const ledger = { appendEvent: vi.fn() };
      const hooks = createProvenanceHooks(profiles.sealedAutonomous(), ledger as any);
      await hooks.onAfterWrite!(makeContext('UPDATE drafts SET title = ?'), { changes: 1 });
      await hooks.onAfterWrite!(makeContext('INSERT INTO Signed_Events VALUES (?)'), { changes: 1 });
      expect(ledger.appendEvent.mock.calls.map(([type, event]) => [type, event.table])).toEqual([['memory.revised', 'drafts']]);
    });

    it('should log events to ledger when provenance is enabled', async () => {
      const mockLedger = {
        appendEvent: vi.fn().mockResolvedValue({ id: 'evt-1' }),
      };
      const config = profiles.sealedAutonomous();
      const hooks = createProvenanceHooks(config, mockLedger as any);

      const ctx = makeContext('INSERT INTO messages (id, text) VALUES (?, ?)');
      await hooks.onAfterWrite!(ctx, { changes: 1 });

      expect(mockLedger.appendEvent).toHaveBeenCalledWith(
        'message.created',
        expect.objectContaining({ table: 'messages', operation: 'INSERT' }),
      );
    });

    it('should not log when changes is 0', async () => {
      const mockLedger = {
        appendEvent: vi.fn().mockResolvedValue({ id: 'evt-1' }),
      };
      const config = profiles.sealedAutonomous();
      const hooks = createProvenanceHooks(config, mockLedger as any);

      const ctx = makeContext('INSERT INTO messages VALUES (?)');
      await hooks.onAfterWrite!(ctx, { changes: 0 });

      expect(mockLedger.appendEvent).not.toHaveBeenCalled();
    });

    it('should not log when provenance is disabled', async () => {
      const mockLedger = {
        appendEvent: vi.fn().mockResolvedValue({ id: 'evt-1' }),
      };
      const config = profiles.mutableDev(); // provenance.enabled = false
      const hooks = createProvenanceHooks(config, mockLedger as any);

      const ctx = makeContext('INSERT INTO messages VALUES (?)');
      await hooks.onAfterWrite!(ctx, { changes: 1 });

      expect(mockLedger.appendEvent).not.toHaveBeenCalled();
    });

    it('should skip logging for provenance-internal tables', async () => {
      const mockLedger = {
        appendEvent: vi.fn().mockResolvedValue({ id: 'evt-1' }),
      };
      const config = profiles.sealedAutonomous();
      const hooks = createProvenanceHooks(config, mockLedger as any);

      const ctx = makeContext('INSERT INTO signed_events VALUES (?)');
      await hooks.onAfterWrite!(ctx, { changes: 1 });

      expect(mockLedger.appendEvent).not.toHaveBeenCalled();
    });

    it('should map conversation table operations correctly', async () => {
      const mockLedger = {
        appendEvent: vi.fn().mockResolvedValue({ id: 'evt-1' }),
      };
      const config = profiles.sealedAutonomous();
      const hooks = createProvenanceHooks(config, mockLedger as any);

      const ctx = makeContext('INSERT INTO conversations (id) VALUES (?)');
      await hooks.onAfterWrite!(ctx, { changes: 1 });

      expect(mockLedger.appendEvent).toHaveBeenCalledWith(
        'conversation.created',
        expect.anything(),
      );
    });
  });

  describe('table extraction', () => {
    it('should extract table from INSERT statement', async () => {
      const config: ProvenanceSystemConfig = {
        ...profiles.sealedAutonomous(),
        storagePolicy: {
          mode: 'sealed',
          protectedTables: ['my_table'],
        },
      };
      const hooks = createProvenanceHooks(config);

      const ctx = makeContext('INSERT INTO my_table (col1) VALUES (?)');
      const result = await hooks.onBeforeWrite!(ctx);
      expect(result).toBe(ctx); // my_table is protected but INSERT is allowed
    });

    it('should block INSERT OR REPLACE in sealed mode (upsert mutation)', async () => {
      const config: ProvenanceSystemConfig = {
        ...profiles.sealedAutonomous(),
        storagePolicy: {
          mode: 'sealed',
          protectedTables: ['my_table'],
        },
      };
      const hooks = createProvenanceHooks(config);

      const ctx = makeContext('INSERT OR REPLACE INTO my_table (col1) VALUES (?)');
      await expect(hooks.onBeforeWrite!(ctx)).rejects.toThrow(ProvenanceViolationError);
    });

    it('should use affectedTables from context when available', async () => {
      const config: ProvenanceSystemConfig = {
        ...profiles.sealedAutonomous(),
        storagePolicy: {
          mode: 'sealed',
          protectedTables: ['protected_table'],
        },
      };
      const hooks = createProvenanceHooks(config);

      // affectedTables says 'protected_table' even though SQL says 'other_table'
      const ctx = makeContext('UPDATE other_table SET x = 1', ['protected_table']);
      await expect(hooks.onBeforeWrite!(ctx)).rejects.toThrow(ProvenanceViolationError);
    });
  });
});
