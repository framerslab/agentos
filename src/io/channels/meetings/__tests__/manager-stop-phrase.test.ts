/**
 * Which chat messages stop a run, and what a stop does to it. A bot's notice tells people to type the stop phrase, so it
 * holds the phrase, and in a meeting with two bots each one reads the other's notices in the chat. Only a message that is
 * the phrase is a stop. The stop purges the run, or leaves and keeps, by the rule the run was sent with, also when no
 * report of the stop reached the manager and the bot's own leaving tells of it. A stop by which the platform revoked what
 * the run took deletes it under either rule, whatever the run's state when the stop comes.
 */
import { resolveStorageAdapter } from '@framers/sql-storage-adapter';
import { describe, it, expect, vi } from 'vitest';
import { harness } from './manager-harness.js';
import { MeetingManager, NoCapacityError, type MeetingManagerEvent } from '../MeetingManager.js';
import { MeetingRoom } from '../MeetingRoom.js';
import { mockEventContext } from '../providers/mock.js';
import { SecretBox } from '../signing.js';
import { SqlEventStore, SqlJobStore, SqlOutbox, SqlRunStore, SqlTranscriptStore, meetingStoresDdl } from '../stores/sql.js';
import type { SendBotRequest } from '../types.js';

type Harness = ReturnType<typeof harness>;

/** A stop phrase in mixed case, as a product names it after itself. */
const STOP_PHRASE = 'Notetaker stop';

/** A person's bot's notice and its short form, written as a product writes them: both tell people to type the phrase. */
function noticeFor(person: string) {
  const link = `https://notes.example/n/${person.toLowerCase()}`;
  return {
    text: `${person} is using Notetaker to take notes in this call. The bot records nothing: the sound is turned into text and dropped at once. Nothing of the call is kept after it ends. Type ${STOP_PHRASE} and I'll leave and delete everything I took. Open ${link} to stop it.`,
    version: '1',
    lateArrivalText: `${person}'s Notetaker is taking notes in this call; type ${STOP_PHRASE} or open ${link} to make it leave and delete everything it took.`,
  };
}

/** Sends a person's bot, with any other field of the send a test gives, and takes its run into the call with its capture open. */
async function joined(h: Harness, person: string, sending: Partial<SendBotRequest> = {}): Promise<string> {
  const sent = await h.manager.sendBot({ ...h.request, idempotencyKey: person, stopPhrase: STOP_PHRASE, notice: noticeFor(person), ...sending });
  if (!sent.ok) throw new Error(`the send for ${person} was refused`);
  const runId = sent.run.runId;
  await h.manager.tick();
  await h.report(runId, 'joining');
  await h.report(runId, 'in_call', { participantCount: 2 });
  await h.report(runId, 'notice_posted');
  await h.report(runId, 'monitor_heartbeat', {}, h.clock.now() + 1); // the monitor's first observation after the notice opens capture
  return runId;
}

async function stateOf(h: Harness, runId: string): Promise<string | undefined> {
  return (await h.stores.runs.get(runId))?.state;
}

/** Whether the bot was told to leave. */
function toldToLeave(h: Harness, runId: string): boolean {
  return (h.provider.commands.get(runId) ?? []).some((command) => command.name === 'leave');
}

describe('the stop phrase in the chat', () => {
  it('stops the run on a message that is the phrase, whatever its case, the whitespace around and inside it, and its closing punctuation', async () => {
    for (const text of ['Notetaker stop', '  notetaker STOP!', 'Notetaker stop.', 'NOTETAKER  stop?!', '\tNotetaker stop \n']) {
      const h = harness();
      const runId = await joined(h, 'Dana');
      await h.report(runId, 'chat_message', { text, sender: 'Sam' });
      expect({ text, state: await stateOf(h, runId) }).toEqual({ text, state: 'purging' });
      expect(h.provider.commands.get(runId)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
    }
  });

  it("leaves the run in the call on another bot's notice, which holds the phrase inside a longer message", async () => {
    const h = harness();
    const runId = await joined(h, 'Dana');
    await h.report(runId, 'chat_message', { text: noticeFor('Sam').text, sender: "Sam's Notetaker" });
    expect(await stateOf(h, runId)).toBe('in_call');
    expect(toldToLeave(h, runId)).toBe(false);
    // the notice is an ordinary chat message: stored and handed to the handlers
    expect(h.seen.filter((e) => e.type === 'bot:chat_message' && e.runId === runId)).toHaveLength(1);
  });

  it("leaves the run in the call on another bot's short notice to a late arrival", async () => {
    const h = harness();
    const runId = await joined(h, 'Dana');
    await h.report(runId, 'chat_message', { text: noticeFor('Sam').lateArrivalText, sender: "Sam's Notetaker" });
    expect(await stateOf(h, runId)).toBe('in_call');
    expect(toldToLeave(h, runId)).toBe(false);
  });

  it('leaves the run in the call on a message that holds the phrase among other words', async () => {
    for (const text of ['Notetaker stop please', 'ok, Notetaker stop', 'Notetaker stopped taking notes?']) {
      const h = harness();
      const runId = await joined(h, 'Dana');
      await h.report(runId, 'chat_message', { text, sender: 'Sam' });
      expect({ text, state: await stateOf(h, runId), left: toldToLeave(h, runId) }).toEqual({ text, state: 'in_call', left: false });
    }
  });

  it("keeps two bots in one chat running when each reads the other's notices, and the phrase still stops both", async () => {
    const h = harness();
    const dana = await joined(h, 'Dana');
    const sam = await joined(h, 'Sam');
    // each bot reads the other's notice, and the short form each one posts when the other arrives
    await h.report(dana, 'chat_message', { text: noticeFor('Sam').text, sender: "Sam's Notetaker" });
    await h.report(sam, 'chat_message', { text: noticeFor('Dana').lateArrivalText, sender: "Dana's Notetaker" });
    await h.report(sam, 'chat_message', { text: noticeFor('Dana').text, sender: "Dana's Notetaker" });
    await h.report(dana, 'chat_message', { text: noticeFor('Sam').lateArrivalText, sender: "Sam's Notetaker" });
    expect([await stateOf(h, dana), await stateOf(h, sam)]).toEqual(['in_call', 'in_call']);
    expect([toldToLeave(h, dana), toldToLeave(h, sam)]).toEqual([false, false]);
    // a participant who types the phrase stops every bot that reads it
    await h.report(dana, 'chat_message', { text: 'Notetaker stop', sender: 'Lee' });
    await h.report(sam, 'chat_message', { text: 'Notetaker stop', sender: 'Lee' });
    expect([await stateOf(h, dana), await stateOf(h, sam)]).toEqual(['purging', 'purging']);
  });

  it('stops the run on a stop_command, which carries no text', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana');
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    expect(await stateOf(h, runId)).toBe('purging');
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual([{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }]);
  });
});

describe('what a stop does, by the rule the run was sent with', () => {
  const STOP_COMMANDS = [{ name: 'suspendCapture' }, { name: 'leave', reason: 'stopped_by_participant' }];

  it("makes a run sent with 'leave' go without a fence: capture closes first, then the bot is told to leave", async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', reason: 'stopped_by_participant' });
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
    expect(await h.stores.transcript.isFenced(runId)).toBe(false);
  });

  it('follows a stop_command by the same rule', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    expect(await stateOf(h, runId)).toBe('leaving');
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
  });

  it("purges a run whose platform revoked what it took, whatever its rule, and one already leaving on an earlier stop", async () => {
    for (const sending of [{ onParticipantStop: 'leave' as const }, { onParticipantStop: 'purge' as const }, {}]) {
      const h = harness();
      const runId = await joined(h, 'Dana', { keep: 'account', ...sending });
      await h.report(runId, 'stop_command', { revoked: true });
      expect({ sending, state: await stateOf(h, runId) }).toEqual({ sending, state: 'purging' });
      expect(await h.stores.transcript.isFenced(runId)).toBe(true);
    }
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'stop_command');
    expect(await stateOf(h, runId)).toBe('leaving');
    h.clock.advance(1_000);
    await h.report(runId, 'stop_command', { revoked: true });
    expect(await stateOf(h, runId)).toBe('purging');
  });

  it("purges a run sent with 'purge', and one sent with no rule", async () => {
    for (const sending of [{ onParticipantStop: 'purge' as const }, {}]) {
      const h = harness();
      const runId = await joined(h, 'Dana', { keep: 'account', ...sending });
      await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' });
      expect({ sending, state: await stateOf(h, runId) }).toEqual({ sending, state: 'purging' });
      expect(await h.stores.transcript.isFenced(runId)).toBe(true);
    }
  });

  it("gives the host's handlers who typed the stop before the run leaves or is purged, on the message marked as the stop", async () => {
    for (const onParticipantStop of ['leave', 'purge'] as const) {
      const h = harness();
      const runId = await joined(h, 'Dana', { onParticipantStop, keep: 'account' });
      const asked: Array<{ data: unknown; state: string }> = [];
      h.manager.on((e) => {
        if (e.type === 'bot:chat_message') asked.push({ data: e.data, state: e.run.state });
      });
      await h.report(runId, 'chat_message', { text: 'Can everyone hear me?', sender: 'Lee' });
      await h.report(runId, 'chat_message', { text: `${STOP_PHRASE}.`, sender: 'Sam' });
      expect(asked).toEqual([
        { data: { text: 'Can everyone hear me?', sender: 'Lee' }, state: 'in_call' },
        { data: { text: `${STOP_PHRASE}.`, sender: 'Sam', stop: true }, state: 'in_call' },
      ]);
    }
  });

  it('follows each run by its own rule when two bots in one chat read one stop', async () => {
    const h = harness();
    const dana = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    const sam = await joined(h, 'Sam', { onParticipantStop: 'purge', keep: 'account' });
    for (const runId of [dana, sam]) await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Lee' });
    expect([await stateOf(h, dana), await stateOf(h, sam)]).toEqual(['leaving', 'purging']);
  });

  it('takes a second stop on a run that is leaving as said: no second command, and the first one\'s kill deadline', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.report(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' });
    const first = await h.stores.runs.get(runId);
    h.clock.advance(5_000);
    // the worker reports the phrase as a stop command too, and another person types it
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    await h.report(runId, 'chat_message', { text: 'notetaker stop!', sender: 'Lee' });
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'leaving', leaveCommandedAt: first?.leaveCommandedAt });
  });

  it('leaves on the retry of a stop whose leave the first attempt could not write', async () => {
    const h = harness();
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    const update = h.stores.runs.update.bind(h.stores.runs);
    let refused = false;
    vi.spyOn(h.stores.runs, 'update').mockImplementation(async (id, patch, expected) => {
      if (!refused && patch.state === 'leaving') {
        refused = true;
        throw new Error('run store unavailable');
      }
      return update(id, patch, expected);
    });
    const stop = mockEventContext(runId, 'chat_message', { text: STOP_PHRASE, sender: 'Sam' }, h.clock.now(), h.provider.tokenOf(runId));
    await expect(h.manager.processProviderEvent('mock', stop)).rejects.toThrow('run store unavailable');
    expect(await stateOf(h, runId)).toBe('in_call');
    expect(await h.manager.processProviderEvent('mock', stop)).toEqual({ accepted: true, applied: 1 });
    expect(await stateOf(h, runId)).toBe('leaving');
    expect(h.provider.commands.get(runId)?.slice(1)).toEqual(STOP_COMMANDS);
  });
});

describe('a stop whose own report never reached the manager, its host away while the worker posted it', () => {
  const LEFT = { reason: 'stopped_by_participant' as const, seconds: 30 };

  /** A run in the call that has heard one sentence. */
  async function heard(h: Harness, sending: Partial<SendBotRequest>): Promise<string> {
    const runId = await joined(h, 'Dana', sending);
    await h.manager.transcriptSink(runId).appendNext({ runId, at: 1, text: 'said before the stop' });
    return runId;
  }

  /** The words the stores hold of a run. */
  async function wordsOf(h: Harness, runId: string): Promise<string[]> {
    return (await h.stores.transcript.read(runId, 0)).map((turn) => turn.text);
  }

  it("purges the run its bot left on it, under 'purge' and with no rule, whatever its Keep", async () => {
    for (const rule of [{ onParticipantStop: 'purge' as const }, {}]) {
      for (const keep of ['account', 'none'] as const) {
        const hooked: string[] = [];
        const h = harness({ purgeHooks: [async (runId) => void hooked.push(runId)] });
        const runId = await heard(h, { keep, ...rule });
        await h.report(runId, 'left', LEFT);
        expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'stopped_by_participant', botName: '', purgedAt: expect.any(Number) });
        expect(await wordsOf(h, runId)).toEqual([]);
        expect(hooked).toEqual([runId]);
        // as after a stop the manager heard of: the purge and the end, billed the seconds the worker counted
        expect(h.seen.map((e) => e.type).slice(-2)).toEqual(['bot:purged', 'bot:done']);
        expect(h.entitlement.settled).toEqual([['res-1', 30]]);
        // nothing is asked of a bot that has gone, and its token's later report changes nothing
        expect(toldToLeave(h, runId)).toBe(false);
        expect(await h.report(runId, 'done', { seconds: 30 })).toEqual({ accepted: true, applied: 0 });
      }
    }
  });

  it('is purged by the next pass when the manager stopped right after the leaving was written', async () => {
    const h = harness();
    const runId = await heard(h, { keep: 'account' });
    const purge = h.stores.transcript.purge.bind(h.stores.transcript);
    const spy = vi.spyOn(h.stores.transcript, 'purge').mockRejectedValueOnce(new Error('the store went away'));
    await h.report(runId, 'left', LEFT);
    expect(await stateOf(h, runId)).toBe('purging');
    spy.mockImplementation(purge);
    await h.peer('m2').tick();
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
    expect(await wordsOf(h, runId)).toEqual([]);
  });

  it('deletes what the run kept when it ended as crashed while the report of the leaving was on its way', async () => {
    const h = harness();
    const runId = await heard(h, { keep: 'account' });
    // the manager reads the run, hands the supplier's totals of the left report to the host's hook, and only then applies
    // it; the crash is told in between
    let told = false;
    Object.assign(h.entitlement, {
      recordSupplierUsage: async () => {
        if (told) return;
        told = true;
        await h.report(runId, 'crashed', { seconds: 30 });
      },
    });
    await h.report(runId, 'left', { ...LEFT, supplierUsage: { streamSeconds: 30, captureSeconds: 30 } });
    expect(told).toBe(true);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'crashed', botName: '', purgedAt: expect.any(Number) });
    expect(await wordsOf(h, runId)).toEqual([]);
  });

  it("keeps a run sent with 'leave', and one its host told to leave with that reason", async () => {
    const leaves = harness();
    const kept = await heard(leaves, { keep: 'account', onParticipantStop: 'leave' });
    await leaves.report(kept, 'left', LEFT);
    expect(await leaves.stores.runs.get(kept)).toMatchObject({ state: 'done', botName: "Dana's notes" });
    expect(await wordsOf(leaves, kept)).toEqual(['said before the stop']);
    const told = harness();
    const runId = await heard(told, { keep: 'account' });
    await told.manager.leaveBot(runId, 'stopped_by_participant');
    const left = mockEventContext(runId, 'left', LEFT, told.clock.now(), told.provider.tokenOf(runId));
    expect(await told.manager.processProviderEvent('mock', left)).toEqual({ accepted: true, applied: 1 });
    // the worker posts the report again: the run is over as its host ended it
    expect(await told.manager.processProviderEvent('mock', left)).toEqual({ accepted: true, applied: 0 });
    expect(await wordsOf(told, runId)).toEqual(['said before the stop']);
  });

  it("deletes what a run kept that was over before the stop's report came, once, and leaves one sent with 'leave' and one its bot left another way", async () => {
    const late = [['left', LEFT], ['stop_command', { sender: 'Sam' }]] as const;
    for (const [type, data] of late) {
      const h = harness();
      const runId = await heard(h, { keep: 'account' });
      // the worker was not heard from, and the run ended without its bot's word
      await h.report(runId, 'crashed', { seconds: 30 });
      expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', reason: 'crashed' });
      h.clock.advance(1_000);
      expect(await h.report(runId, 'left', { reason: 'ended', seconds: 30 }), 'left another way').toEqual({ accepted: true, applied: 0 });
      expect(await wordsOf(h, runId)).toEqual(['said before the stop']);
      h.clock.advance(1_000);
      expect(await h.report(runId, type, data), type).toEqual({ accepted: true, applied: 1 });
      expect(await wordsOf(h, runId), type).toEqual([]);
      expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
      expect(h.provider.deleted).toEqual([runId]);
      h.clock.advance(1_000);
      expect(await h.report(runId, type, data), `${type} again`).toEqual({ accepted: true, applied: 0 });
      const leaves = harness();
      const kept = await heard(leaves, { keep: 'account', onParticipantStop: 'leave' });
      await leaves.report(kept, 'crashed', { seconds: 30 });
      leaves.clock.advance(1_000);
      expect(await leaves.report(kept, type, data), `${type} under leave`).toEqual({ accepted: true, applied: 0 });
      expect(await wordsOf(leaves, kept), type).toEqual(['said before the stop']);
    }
  });
});

describe('a stop by which the platform revoked what the run took, on a run that is over', () => {
  /** A run sent to leave and keep on a stop, which heard one sentence, was stopped by a participant and is `done`. */
  async function ended(h: Harness, keep: 'none' | 'account'): Promise<string> {
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep });
    await h.manager.transcriptSink(runId).appendNext({ runId, at: 1, text: 'said before the stop' });
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    await h.report(runId, 'left', { reason: 'stopped_by_participant', seconds: 30 });
    return runId;
  }

  /** The run ids the host's purge hook was called with. */
  function purgeHook(h: Harness): string[] {
    const called: string[] = [];
    h.manager.addPurgeHook(async (runId) => {
      called.push(runId);
    });
    return called;
  }

  it('deletes what a completed run kept, where a stop that is not revoked leaves it, and a second one finds nothing to delete', async () => {
    const h = harness();
    const hooked = purgeHook(h);
    const runId = await ended(h, 'account');
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: "Dana's notes" });
    // a stop that is not revoked is a report about a run that is over: dropped, and what the run kept stays
    h.clock.advance(1_000);
    expect(await h.report(runId, 'stop_command', { sender: 'Sam' })).toEqual({ accepted: true, applied: 0 });
    expect((await h.stores.transcript.read(runId, 0)).map((turn) => turn.text)).toEqual(['said before the stop']);
    h.clock.advance(1_000);
    const revoked = mockEventContext(runId, 'stop_command', { revoked: true }, h.clock.now(), h.provider.tokenOf(runId));
    const first = await h.manager.processProviderEvent('mock', revoked);
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect((await h.stores.events.read(runId, 0)).filter((e) => e.type === 'bot:transcript' || e.type === 'bot:stop_command').map((e) => e.purged)).toEqual([true, true]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
    expect(hooked).toEqual([runId]);
    expect(h.provider.deleted).toEqual([runId]);
    expect(h.seen.at(-1)).toMatchObject({ type: 'bot:purged', data: { reason: 'deleted' } });
    expect(first).toEqual({ accepted: true, applied: 1 });
    // the same report sent again, and a later one, find the run purged
    expect(await h.manager.processProviderEvent('mock', revoked)).toEqual({ accepted: true, applied: 0 });
    h.clock.advance(1_000);
    expect(await h.report(runId, 'stop_command', { revoked: true })).toEqual({ accepted: true, applied: 0 });
    expect(hooked).toEqual([runId]);
    expect(h.seen.filter((e) => e.type === 'bot:purged')).toHaveLength(1);
  });

  it("deletes what the run kept when the run completes while the stop's event is on its way to the destinations", async () => {
    // the bot's left report is taken while the revoked stop's event goes to the owner's destinations: the stop was read
    // for a run that is leaving, and is carried out on one that is done
    let meanwhile: (() => Promise<unknown>) | undefined;
    const h = harness({
      destinationsFor: async () => {
        const work = meanwhile;
        meanwhile = undefined;
        await work?.();
        return ['hook-1'];
      },
    });
    const hooked = purgeHook(h);
    const runId = await joined(h, 'Dana', { onParticipantStop: 'leave', keep: 'account' });
    await h.manager.transcriptSink(runId).appendNext({ runId, at: 1, text: 'said before the stop' });
    await h.report(runId, 'stop_command', { sender: 'Sam' });
    expect(await stateOf(h, runId)).toBe('leaving');
    h.clock.advance(1_000);
    meanwhile = () => h.report(runId, 'left', { reason: 'stopped_by_participant', seconds: 30 });
    await h.report(runId, 'stop_command', { revoked: true });
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    // the stop's event reached the handlers, the run completed, and then what it kept was deleted
    expect(h.seen.map((e) => e.type).slice(-4)).toEqual(['bot:stop_command', 'bot:left', 'bot:done', 'bot:purged']);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
    expect(hooked).toEqual([runId]);
    // the content the destinations were owed is emptied: the sentence, the first stop and the revoked one
    expect((await h.stores.outbox.listByRun(runId)).filter((d) => d.purged).map((d) => d.payload)).toEqual(['', '', '']);
  });

  it("runs the host's purge hooks for a run that failed before it joined", async () => {
    const h = harness();
    const hooked = purgeHook(h);
    let token = '';
    h.provider.beforeDispatch = async (input) => {
      token = input.workerToken;
      throw new NoCapacityError();
    };
    const sent = await h.manager.sendBot({ ...h.request, keep: 'account' });
    if (!sent.ok) throw new Error('the send was refused');
    const runId = sent.run.runId;
    await h.manager.tick();
    expect(await stateOf(h, runId)).toBe('failed');
    const revoked = await h.manager.processProviderEvent('mock', mockEventContext(runId, 'stop_command', { revoked: true }, h.clock.now(), token));
    expect(hooked).toEqual([runId]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'failed', purgedAt: expect.any(Number) });
    expect(revoked).toEqual({ accepted: true, applied: 1 });
  });

  it('deletes what the host saved from a run kept nowhere, and a second one finds nothing to delete', async () => {
    const saved = new Map<string, string[]>();
    const h = harness({
      beforeComplete: async (run, turns) => void saved.set(run.runId, turns.map((turn) => turn.text)),
      purgeHooks: [async (runId) => void saved.delete(runId)],
    });
    const runId = await ended(h, 'none');
    // the run's end removed what the library held of it, and the host's step had saved what it was handed before that
    expect(await h.stores.transcript.read(runId, 0)).toEqual([]);
    expect([...saved]).toEqual([[runId, ['said before the stop']]]);
    h.clock.advance(1_000);
    const first = await h.report(runId, 'stop_command', { revoked: true });
    expect([...saved]).toEqual([]);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
    expect(first).toEqual({ accepted: true, applied: 1 });
    h.clock.advance(1_000);
    expect(await h.report(runId, 'stop_command', { revoked: true })).toEqual({ accepted: true, applied: 0 });
    expect(h.seen.filter((e) => e.type === 'bot:purged')).toHaveLength(1);
  });

  it("tells the host's handlers that the platform asked for it: on the stop of a run that is going on, and on the purge of one that is over", async () => {
    const going = harness();
    const active = await joined(going, 'Dana', { keep: 'account' });
    await going.report(active, 'stop_command', { revoked: true });
    expect(going.seen.filter((e) => e.type === 'bot:stop_command').map((e) => e.data)).toEqual([{ revoked: true }]);
    const over = harness();
    const done = await ended(over, 'account');
    over.clock.advance(1_000);
    await over.report(done, 'stop_command', { revoked: true });
    expect(over.seen.filter((e) => e.type === 'bot:purged').map((e) => e.data)).toEqual([{ reason: 'deleted', revoked: true }]);
    // the owner's own deletion of such a run says nothing of it, nor does a participant's stop
    const owner = harness();
    const kept = await ended(owner, 'account');
    await owner.manager.purgeRun(kept);
    expect(owner.seen.filter((e) => e.type === 'bot:purged').map((e) => e.data)).toEqual([{ reason: 'deleted' }]);
    expect(owner.seen.filter((e) => e.type === 'bot:stop_command').map((e) => e.data)).toEqual([{ sender: 'Sam' }]);
  });

  it("tells them that also on a run whose bot has left, over the SQL stores, which keep one fence for a run's turns and its events", async () => {
    const db = await resolveStorageAdapter({ filePath: ':memory:', priority: ['better-sqlite3'] });
    try {
      const tablePrefix = 'mt_revoked';
      await db.exec(meetingStoresDdl(tablePrefix, 'sqlite'));
      const options = { db, tablePrefix };
      let begun!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => { begun = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const h = harness();
      const manager = new MeetingManager({
        managerId: 'sql',
        stores: {
          ...h.stores, runs: new SqlRunStore({ ...options, box: new SecretBox(Buffer.alloc(32, 1)) }), jobs: new SqlJobStore(options),
          transcript: new SqlTranscriptStore(options), events: new SqlEventStore(options), outbox: new SqlOutbox(options),
        },
        room: new MeetingRoom(h.rooms),
        reportUrlFor: (runId, provider) => `https://product.test/events/${provider}/${runId}`,
        beforeComplete: async () => {
          begun();
          await gate; // the run is in `left`, its turns fenced, while the host's step is at work
        },
      });
      manager.registerProvider(h.provider);
      const seen: MeetingManagerEvent[] = [];
      manager.on((e) => void seen.push(e));
      const report: Harness['report'] = (runId, type, data = {}, at = h.clock.now()) =>
        manager.processProviderEvent('mock', mockEventContext(runId, type, data, at, h.provider.tokenOf(runId)));
      const runId = await joined({ ...h, manager, report }, 'Dana', { keep: 'account' });
      const ended = report(runId, 'left', { reason: 'ended', seconds: 30 });
      await started;
      expect(await report(runId, 'stop_command', { revoked: true, sender: 'Sam' })).toEqual({ accepted: true, applied: 1 });
      // the platform's mark alone: who sent it is content, which the fence keeps from the store and from the handlers
      expect(seen.filter((e) => e.type === 'bot:stop_command').map((e) => e.data)).toEqual([{ revoked: true }]);
      release();
      await ended;
      await manager.tick();
      expect(await manager.getRun(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
    } finally {
      await db.close();
    }
  });

  it('tells them that also when an earlier deletion of the run sent its own event and failed before its end', async () => {
    let down = false;
    const h = harness({
      destinationsFor: async () => {
        if (down) throw new Error('the destinations are down');
        return [];
      },
    });
    const runId = await ended(h, 'account');
    down = true;
    await expect(h.manager.purgeRun(runId)).rejects.toThrow('the destinations are down');
    down = false;
    h.clock.advance(1_000);
    const revoked = mockEventContext(runId, 'stop_command', { revoked: true }, h.clock.now(), h.provider.tokenOf(runId));
    expect(await h.manager.processProviderEvent('mock', revoked)).toEqual({ accepted: true, applied: 1 });
    expect(await h.manager.processProviderEvent('mock', revoked)).toEqual({ accepted: true, applied: 0 });
    expect(h.seen.filter((e) => e.type === 'bot:purged').map((e) => e.data)).toEqual([{ reason: 'deleted' }, { reason: 'deleted', revoked: true }]);
  });

  it('empties the content deliveries that a manager which does not scrub them left for a run kept nowhere', async () => {
    const h = harness({ scrubUnkeptOutbox: false, destinationsFor: async () => ['hook-1'] });
    const runId = await ended(h, 'none');
    expect((await h.stores.outbox.listByRun(runId)).some((d) => d.payload.includes('said before the stop'))).toBe(true);
    h.clock.advance(1_000);
    await h.report(runId, 'stop_command', { revoked: true });
    // the sentence and the stop that ended the run
    expect((await h.stores.outbox.listByRun(runId)).filter((d) => d.purged).map((d) => d.payload)).toEqual(['', '']);
    expect((await h.stores.outbox.listByRun(runId)).some((d) => d.payload.includes('said before the stop'))).toBe(false);
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', purgedAt: expect.any(Number) });
  });

  it('is carried out by the report sent again after a step of the deletion failed', async () => {
    const h = harness();
    let down = true;
    h.manager.addPurgeHook(async () => {
      if (down) throw new Error('the session store is down');
    });
    const runId = await ended(h, 'account');
    const revoked = mockEventContext(runId, 'stop_command', { revoked: true }, h.clock.now() + 1_000, h.provider.tokenOf(runId));
    await expect(h.manager.processProviderEvent('mock', revoked)).rejects.toThrow('the session store is down');
    expect((await h.stores.runs.get(runId))?.purgedAt).toBeUndefined();
    down = false;
    expect(await h.manager.processProviderEvent('mock', revoked)).toEqual({ accepted: true, applied: 1 });
    expect(await h.stores.runs.get(runId)).toMatchObject({ state: 'done', botName: '', purgedAt: expect.any(Number) });
  });
});
