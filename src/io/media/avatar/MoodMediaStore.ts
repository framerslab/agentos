/**
 * @module io/media/avatar/MoodMediaStore
 *
 * Persistent `@framers/sql-storage-adapter` store for character
 * {@link MoodMediaManifest} records. Stores immutable asset identifiers,
 * content hashes, identity versions, and canonical URLs — refusing inline
 * `data:` binary blobs by default so media bytes stay in object storage.
 */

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

export interface MoodMediaStoreOptions {
  /** Host `@framers/sql-storage-adapter` instance (never closed by this store). */
  adapter: StorageAdapter;
  /** Auto-create table and indexes before first read/write. Default: `true`. */
  ensureSchema?: boolean;
  /** Allow storing inline `data:image/...` URLs. Default: `false` (rejects binary blobs in SQL). */
  allowDataUrls?: boolean;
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
    throw new Error('Refusing to store raw data: URI blob in SQL; upload media to object storage and store a canonical URL or asset ID.');
  }
}

function stableAssetId(characterId: string, asset: MoodMediaAsset, isNeutral: boolean): string {
  if (asset.id && asset.id.trim()) return asset.id.trim();
  const mood = isNeutral ? 'neutral' : (asset.mood.trim().toLowerCase() || 'neutral');
  return `${characterId}:${mood}:${asset.kind}`;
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

  /** Replace all stored mood media rows for a character with `manifest`. */
  async saveManifest(manifest: MoodMediaManifest): Promise<void> {
    await this.ensureSchema();
    const now = new Date().toISOString();
    const characterId = manifest.characterId.trim();
    if (!characterId) throw new Error('MoodMediaManifest.characterId must be non-empty.');

    const rows: Array<{ asset: MoodMediaAsset; isNeutral: boolean; assetId: string }> = [];
    const seen = new Set<string>();

    const neutralId = stableAssetId(characterId, manifest.neutralAsset, true);
    assertStorableUrl(manifest.neutralAsset.url, this.allowDataUrls);
    if (manifest.neutralAsset.posterUrl) {
      assertStorableUrl(manifest.neutralAsset.posterUrl, this.allowDataUrls);
    }
    rows.push({
      asset: { ...manifest.neutralAsset, id: neutralId, mood: 'neutral' },
      isNeutral: true,
      assetId: neutralId,
    });
    seen.add(neutralId);

    for (const entry of manifest.entries) {
      const id = stableAssetId(characterId, entry, false);
      if (seen.has(id)) continue;
      assertStorableUrl(entry.url, this.allowDataUrls);
      if (entry.posterUrl) assertStorableUrl(entry.posterUrl, this.allowDataUrls);
      seen.add(id);
      rows.push({ asset: { ...entry, id }, isNeutral: false, assetId: id });
    }

    const writeAll = async (db: StorageAdapter): Promise<void> => {
      await db.run(`DELETE FROM ${AVATAR_MOOD_MEDIA_TABLE} WHERE character_id = ?`, [characterId]);
      for (const item of rows) {
        await this.insertRow(db, characterId, item.assetId, item.asset, item.isNeutral, manifest.version, manifest.identityVersion, now);
      }
    };

    if (typeof this.adapter.transaction === 'function') {
      await this.adapter.transaction(writeAll);
    } else {
      await writeAll(this.adapter);
    }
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
    const now = new Date().toISOString();
    const normalized: MoodMediaAsset = {
      ...asset,
      id: assetId,
      mood: isNeutral ? 'neutral' : (asset.mood.trim().toLowerCase() || 'neutral'),
      identityVersion: asset.identityVersion ?? opts?.identityVersion,
    };

    await this.insertRow(
      this.adapter,
      cid,
      assetId,
      normalized,
      isNeutral,
      opts?.manifestVersion ?? 1,
      normalized.identityVersion,
      now,
    );
    return normalized;
  }

  /** Remove a single asset row by `assetId`. */
  async removeAsset(characterId: string, assetId: string): Promise<void> {
    await this.ensureSchema();
    await this.adapter.run(
      `DELETE FROM ${AVATAR_MOOD_MEDIA_TABLE} WHERE character_id = ? AND asset_id = ?`,
      [characterId.trim(), assetId.trim()],
    );
  }

  /** Load a character's full {@link MoodMediaManifest}, or `null` if none exists. */
  async getManifest(characterId: string): Promise<MoodMediaManifest | null> {
    await this.ensureSchema();
    const rows = await this.adapter.all<StoredRow>(
      `SELECT * FROM ${AVATAR_MOOD_MEDIA_TABLE} WHERE character_id = ? ORDER BY is_neutral DESC, mood ASC, asset_id ASC`,
      [characterId.trim()],
    );
    if (!rows || rows.length === 0) return null;

    const neutralRow = rows.find((r) => Boolean(r.is_neutral)) ?? rows.find((r) => r.mood === 'neutral') ?? rows[0]!;
    const neutralAsset = rowToAsset(neutralRow);
    const entries = rows.map(rowToAsset);

    return {
      characterId: neutralRow.character_id,
      version: neutralRow.manifest_version || 1,
      identityVersion: neutralRow.identity_version ?? undefined,
      neutralAsset,
      entries,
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

  private async insertRow(
    db: StorageAdapter,
    characterId: string,
    assetId: string,
    asset: MoodMediaAsset,
    isNeutral: boolean,
    manifestVersion: number,
    identityVersion: string | undefined,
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
        asset.identityVersion ?? identityVersion ?? null,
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
