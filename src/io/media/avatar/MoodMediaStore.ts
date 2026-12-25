/**
 * @module io/media/avatar/MoodMediaStore
 *
 * Persistent `@framers/sql-storage-adapter` store for character
 * {@link MoodMediaManifest} records. Stores immutable asset identifiers,
 * content hashes, manifest & asset identity versions, manifest-level mood
 * aliases, and canonical URLs — refusing inline `data:` binary blobs by
 * default so media bytes stay in object storage.
 */

import { createHash } from 'node:crypto';
import type { StorageAdapter } from '@framers/sql-storage-adapter';
import {
  isSafeMoodMediaUrl,
  type MoodMediaAsset,
  type MoodMediaAssetStatus,
  type MoodMediaKind,
  type MoodMediaManifest,
  type MoodPadPoint,
} from '../../avatar/moodMedia.js';

export const AVATAR_MOOD_MEDIA_TABLE = 'agentos_avatar_mood_media';
export const AVATAR_MOOD_MANIFESTS_TABLE = 'agentos_avatar_mood_manifests';

export interface MoodMediaStoreOptions {
  /** Host `@framers/sql-storage-adapter` instance (never closed by this store). */
  adapter: StorageAdapter;
  /** Auto-create tables and indexes before first read/write. Default: `true`. */
  ensureSchema?: boolean;
  /** Allow storing inline `data:image/...` URLs. Default: `false` (rejects binary blobs in SQL). */
  allowDataUrls?: boolean;
}

interface JoinedStoredRow extends StoredRow {
  header_character_id: string | null;
  header_manifest_version: number | null;
  header_identity_version: string | null;
  header_mood_aliases_json: string | null;
}

interface StoredRow {
  character_id: string;
  asset_id: string;
  content_hash: string | null;
  identity_version: string | null;
  manifest_version: number;
  is_neutral: number;
  kind: string;
  mood: string;
  url: string;
  poster_url: string | null;
  mime_type: string | null;
  loop: number | null;
  duration_ms: number | null;
  aliases_json: string | null;
  pad_json: string | null;
  intensity_range_json: string | null;
  alt_text: string | null;
  drift_score: number | null;
  status: string;
  metadata_json: string | null;
  updated_at: string;
}

const DDL = `
CREATE TABLE IF NOT EXISTS ${AVATAR_MOOD_MANIFESTS_TABLE} (
  character_id TEXT NOT NULL PRIMARY KEY,
  manifest_version INTEGER NOT NULL DEFAULT 1,
  identity_version TEXT,
  mood_aliases_json TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ${AVATAR_MOOD_MEDIA_TABLE} (
  character_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  content_hash TEXT,
  identity_version TEXT,
  manifest_version INTEGER NOT NULL DEFAULT 1,
  is_neutral INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  mood TEXT NOT NULL,
  url TEXT NOT NULL,
  poster_url TEXT,
  mime_type TEXT,
  loop INTEGER,
  duration_ms INTEGER,
  aliases_json TEXT,
  pad_json TEXT,
  intensity_range_json TEXT,
  alt_text TEXT,
  drift_score REAL,
  status TEXT NOT NULL DEFAULT 'ready',
  metadata_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (character_id, asset_id)
);
CREATE INDEX IF NOT EXISTS idx_agentos_avatar_mood_media_char_mood
  ON ${AVATAR_MOOD_MEDIA_TABLE} (character_id, mood);
`;

function assertStorableUrl(url: string, allowDataUrls: boolean): void {
  if (!isSafeMoodMediaUrl(url)) {
    throw new Error(`Refusing unsafe mood media URL: ${url.slice(0, 64)}`);
  }
  if (!allowDataUrls && /^data:/i.test(url.trim())) {
    throw new Error(
      'Refusing to store raw data: URI blob in SQL; upload media to object storage and store a canonical URL or asset ID.',
    );
  }
}

/**
 * Derive a deterministic asset ID when the caller omits `asset.id`.
 * Includes mood, kind, canonical URL, and intensity range in the digest so
 * distinct variants for the same mood and kind receive distinct IDs while
 * exact duplicates (such as a repeated neutral asset) deduplicate cleanly.
 */
function stableAssetId(characterId: string, asset: MoodMediaAsset, isNeutral: boolean): string {
  if (asset.id && asset.id.trim()) return asset.id.trim();
  const mood = isNeutral ? 'neutral' : (asset.mood.trim().toLowerCase() || 'neutral');
  const rangePart = asset.intensityRange
    ? `${asset.intensityRange[0]},${asset.intensityRange[1]}`
    : '';
  const sig = `${mood}|${asset.kind}|${asset.url.trim()}|${rangePart}`;
  const digest = createHash('sha256').update(sig).digest('hex').slice(0, 12);
  return `${characterId}:${mood}:${asset.kind}:${digest}`;
}

function parseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function rowToAsset(row: StoredRow): MoodMediaAsset {
  return {
    id: row.asset_id,
    contentHash: row.content_hash ?? undefined,
    identityVersion: row.identity_version ?? undefined,
    kind: row.kind as MoodMediaKind,
    mood: row.mood,
    url: row.url,
    posterUrl: row.poster_url ?? undefined,
    mimeType: row.mime_type ?? undefined,
    loop: row.loop === null || row.loop === undefined ? undefined : Boolean(row.loop),
    durationMs: row.duration_ms ?? undefined,
    aliases: parseJson<string[]>(row.aliases_json),
    padAnchor: parseJson<MoodPadPoint>(row.pad_json),
    intensityRange: parseJson<[number, number]>(row.intensity_range_json),
    altText: row.alt_text ?? undefined,
    driftScore: row.drift_score ?? undefined,
    status: (row.status as MoodMediaAssetStatus) || 'ready',
    metadata: parseJson<Record<string, unknown>>(row.metadata_json),
  };
}

/**
 * SQL-backed persistence for character mood-to-media manifests built on
 * `@framers/sql-storage-adapter`.
 */
export class MoodMediaStore {
  private readonly adapter: StorageAdapter;
  private readonly shouldEnsureSchema: boolean;
  private readonly allowDataUrls: boolean;
  private readonly characterLocks = new Map<string, Promise<void>>();
  private schemaReady = false;

  constructor(options: MoodMediaStoreOptions) {
    this.adapter = options.adapter;
    this.shouldEnsureSchema = options.ensureSchema ?? true;
    this.allowDataUrls = options.allowDataUrls ?? false;
  }

  async ensureSchema(): Promise<void> {
    if (this.schemaReady) return;
    if (this.shouldEnsureSchema) {
      await this.adapter.exec(DDL);
    }
    this.schemaReady = true;
  }

  private async withCharacterLock<T>(characterId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.characterLocks.get(characterId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.characterLocks.set(characterId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.characterLocks.get(characterId) === chained) {
        this.characterLocks.delete(characterId);
      }
    }
  }

  /** Replace all stored mood media rows for a character with `manifest`. */
  async saveManifest(manifest: MoodMediaManifest): Promise<void> {
    await this.ensureSchema();
    const characterId = manifest.characterId.trim();
    if (!characterId) throw new Error('MoodMediaManifest.characterId must be non-empty.');

    const rows: Array<{ asset: MoodMediaAsset; isNeutral: boolean; assetId: string }> = [];
    const seenIds = new Set<string>();

    const neutralUrl = manifest.neutralAsset.url.trim();
    const neutralRangeKey = manifest.neutralAsset.intensityRange
      ? `${manifest.neutralAsset.intensityRange[0]},${manifest.neutralAsset.intensityRange[1]}`
      : '';
    const neutralId = stableAssetId(characterId, manifest.neutralAsset, true);
    assertStorableUrl(neutralUrl, this.allowDataUrls);
    if (manifest.neutralAsset.posterUrl) {
      assertStorableUrl(manifest.neutralAsset.posterUrl, this.allowDataUrls);
    }
    rows.push({
      asset: { ...manifest.neutralAsset, id: neutralId, mood: 'neutral' },
      isNeutral: true,
      assetId: neutralId,
    });
    seenIds.add(neutralId);

    for (const entry of manifest.entries) {
      const normalizedMood = entry.mood.trim().toLowerCase() || 'neutral';
      const trimmedUrl = entry.url.trim();
      const entryRangeKey = entry.intensityRange
        ? `${entry.intensityRange[0]},${entry.intensityRange[1]}`
        : '';
      // Deduplicate only when `entries` repeats the exact same neutral asset (same kind, URL, and intensityRange).
      if (
        normalizedMood === 'neutral' &&
        entry.kind === manifest.neutralAsset.kind &&
        trimmedUrl === neutralUrl &&
        entryRangeKey === neutralRangeKey &&
        (!entry.id || entry.id.trim() === neutralId)
      ) {
        continue;
      }
      const id = stableAssetId(characterId, entry, false);
      if (seenIds.has(id)) continue;
      assertStorableUrl(trimmedUrl, this.allowDataUrls);
      if (entry.posterUrl) assertStorableUrl(entry.posterUrl, this.allowDataUrls);
      seenIds.add(id);
      rows.push({ asset: { ...entry, id }, isNeutral: false, assetId: id });
    }

    const manifestVersion = Math.max(1, Math.floor(manifest.version || 1));
    const manifestIdentityVersion = manifest.identityVersion ?? null;
    const moodAliasesJson =
      manifest.moodAliases && Object.keys(manifest.moodAliases).length > 0
        ? JSON.stringify(manifest.moodAliases)
        : null;

    await this.withCharacterLock(characterId, async () => {
      const now = new Date().toISOString();
      const writeAll = async (db: StorageAdapter): Promise<void> => {
        // Upsert the parent manifest row first so PostgreSQL acquires a per-character
        // PK row lock before deleting/reinserting asset rows under concurrent first saves.
        await this.upsertManifestHeader(
          db,
          characterId,
          manifestVersion,
          manifestIdentityVersion,
          moodAliasesJson,
          now,
        );
        await db.run(`DELETE FROM ${AVATAR_MOOD_MEDIA_TABLE} WHERE character_id = ?`, [characterId]);
        for (const item of rows) {
          await this.insertRow(
            db,
            characterId,
            item.assetId,
            item.asset,
            item.isNeutral,
            manifestVersion,
            now,
          );
        }
      };

      if (typeof this.adapter.transaction === 'function') {
        await this.adapter.transaction(writeAll);
      } else {
        await writeAll(this.adapter);
      }
    });
  }

  /** Upsert one mood media asset for `characterId`. */
  async upsertAsset(
    characterId: string,
    asset: MoodMediaAsset,
    opts?: { isNeutral?: boolean; manifestVersion?: number; identityVersion?: string },
  ): Promise<MoodMediaAsset> {
    await this.ensureSchema();
    const cid = characterId.trim();
    if (!cid) throw new Error('characterId must be non-empty.');
    assertStorableUrl(asset.url, this.allowDataUrls);
    if (asset.posterUrl) assertStorableUrl(asset.posterUrl, this.allowDataUrls);

    const isNeutral = Boolean(opts?.isNeutral);
    const assetId = stableAssetId(cid, asset, isNeutral);
    const normalized: MoodMediaAsset = {
      ...asset,
      id: assetId,
      mood: isNeutral ? 'neutral' : (asset.mood.trim().toLowerCase() || 'neutral'),
      identityVersion: asset.identityVersion ?? opts?.identityVersion,
    };

    await this.withCharacterLock(cid, async () => {
      const now = new Date().toISOString();
      await this.insertRow(
        this.adapter,
        cid,
        assetId,
        normalized,
        isNeutral,
        opts?.manifestVersion ?? 1,
        now,
      );
    });
    return normalized;
  }

  /** Remove a single asset row by `assetId`. */
  async removeAsset(characterId: string, assetId: string): Promise<void> {
    await this.ensureSchema();
    const cid = characterId.trim();
    await this.withCharacterLock(cid, async () => {
      await this.adapter.run(
        `DELETE FROM ${AVATAR_MOOD_MEDIA_TABLE} WHERE character_id = ? AND asset_id = ?`,
        [cid, assetId.trim()],
      );
    });
  }

  /** Load a character's full {@link MoodMediaManifest}, or `null` if none exists. */
  async getManifest(characterId: string): Promise<MoodMediaManifest | null> {
    await this.ensureSchema();
    const cid = characterId.trim();
    // Read manifest header and asset rows in one single statement so SQLite and
    // PostgreSQL MVCC evaluate both against the exact same committed snapshot.
    const rows = await this.adapter.all<JoinedStoredRow>(
      `SELECT
        a.*,
        m.character_id AS header_character_id,
        m.manifest_version AS header_manifest_version,
        m.identity_version AS header_identity_version,
        m.mood_aliases_json AS header_mood_aliases_json
      FROM ${AVATAR_MOOD_MEDIA_TABLE} a
      LEFT JOIN ${AVATAR_MOOD_MANIFESTS_TABLE} m
        ON m.character_id = a.character_id
      WHERE a.character_id = ?
      ORDER BY a.is_neutral DESC, a.mood ASC, a.asset_id ASC`,
      [cid],
    );
    if (!rows || rows.length === 0) return null;

    const neutralRow =
      rows.find((r) => Boolean(r.is_neutral)) ??
      rows.find((r) => r.mood === 'neutral') ??
      rows[0]!;
    const neutralAsset = rowToAsset(neutralRow);
    const entries = rows.map(rowToAsset);
    const hasHeader = neutralRow.header_character_id !== null && neutralRow.header_character_id !== undefined;
    const moodAliases = parseJson<Record<string, string>>(neutralRow.header_mood_aliases_json ?? null);

    return {
      characterId: neutralRow.character_id,
      version: neutralRow.header_manifest_version ?? neutralRow.manifest_version ?? 1,
      identityVersion: hasHeader
        ? (neutralRow.header_identity_version ?? undefined)
        : (neutralRow.identity_version ?? undefined),
      neutralAsset,
      entries,
      ...(moodAliases ? { moodAliases } : {}),
    };
  }

  /** List all character IDs with stored mood media manifests. */
  async listCharacterIds(): Promise<string[]> {
    await this.ensureSchema();
    const rows = await this.adapter.all<{ character_id: string }>(
      `SELECT DISTINCT character_id FROM ${AVATAR_MOOD_MEDIA_TABLE} ORDER BY character_id ASC`,
    );
    return (rows ?? []).map((r) => r.character_id);
  }

  private async upsertManifestHeader(
    db: StorageAdapter,
    characterId: string,
    manifestVersion: number,
    identityVersion: string | null,
    moodAliasesJson: string | null,
    updatedAt: string,
  ): Promise<void> {
    await db.run(
      `INSERT INTO ${AVATAR_MOOD_MANIFESTS_TABLE} (
        character_id, manifest_version, identity_version, mood_aliases_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (character_id) DO UPDATE SET
        manifest_version = excluded.manifest_version,
        identity_version = excluded.identity_version,
        mood_aliases_json = excluded.mood_aliases_json,
        updated_at = excluded.updated_at`,
      [characterId, manifestVersion, identityVersion, moodAliasesJson, updatedAt],
    );
  }

  private async insertRow(
    db: StorageAdapter,
    characterId: string,
    assetId: string,
    asset: MoodMediaAsset,
    isNeutral: boolean,
    manifestVersion: number,
    updatedAt: string,
  ): Promise<void> {
    await db.run(
      `INSERT INTO ${AVATAR_MOOD_MEDIA_TABLE} (
        character_id, asset_id, content_hash, identity_version, manifest_version,
        is_neutral, kind, mood, url, poster_url, mime_type, loop, duration_ms,
        aliases_json, pad_json, intensity_range_json, alt_text, drift_score,
        status, metadata_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (character_id, asset_id) DO UPDATE SET
        content_hash = excluded.content_hash,
        identity_version = excluded.identity_version,
        manifest_version = excluded.manifest_version,
        is_neutral = excluded.is_neutral,
        kind = excluded.kind,
        mood = excluded.mood,
        url = excluded.url,
        poster_url = excluded.poster_url,
        mime_type = excluded.mime_type,
        loop = excluded.loop,
        duration_ms = excluded.duration_ms,
        aliases_json = excluded.aliases_json,
        pad_json = excluded.pad_json,
        intensity_range_json = excluded.intensity_range_json,
        alt_text = excluded.alt_text,
        drift_score = excluded.drift_score,
        status = excluded.status,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at`,
      [
        characterId,
        assetId,
        asset.contentHash ?? null,
        asset.identityVersion ?? null,
        Math.max(1, Math.floor(manifestVersion || 1)),
        isNeutral ? 1 : 0,
        asset.kind,
        asset.mood.trim().toLowerCase() || 'neutral',
        asset.url.trim(),
        asset.posterUrl ? asset.posterUrl.trim() : null,
        asset.mimeType ?? null,
        asset.loop === undefined ? null : asset.loop ? 1 : 0,
        asset.durationMs ?? null,
        asset.aliases ? JSON.stringify(asset.aliases) : null,
        asset.padAnchor ? JSON.stringify(asset.padAnchor) : null,
        asset.intensityRange ? JSON.stringify(asset.intensityRange) : null,
        asset.altText ?? null,
        asset.driftScore ?? null,
        asset.status ?? 'ready',
        asset.metadata ? JSON.stringify(asset.metadata) : null,
        updatedAt,
      ],
    );
  }
}
