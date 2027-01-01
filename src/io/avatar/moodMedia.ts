/**
 * @module io/avatar/moodMedia
 *
 * Pure, DOM-free mood-to-media manifest normalization, PAD-aware deterministic
 * asset resolution with anti-flicker hysteresis, and static persona catalog
 * inspection. Imports zero Node.js built-ins so browser bundlers can import
 * this module directly from `@framers/agentos/io/avatar/client`.
 */

import type {
  AvatarConfig,
  AvatarIdentityPackage,
} from '../../api/types.js';
import type { PersonaAvatarConfig } from '../../cognition/substrate/personas/IPersonaDefinition.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Visual media asset category mapped to a character mood or PAD region. */
export type MoodMediaKind = 'image' | 'video' | 'animated_emote' | 'sprite';

/** Continuous 3-axis affect coordinate in `[-1, 1]`. */
export interface MoodPadPoint {
  readonly pleasure: number;
  readonly valence?: number;
  readonly arousal: number;
  readonly dominance: number;
}

/** Input affect coordinate accepting either `valence` (matching `PADState`) or `pleasure`. */
export type MoodPadInput =
  | MoodPadPoint
  | {
      readonly valence: number;
      readonly pleasure?: number;
      readonly arousal: number;
      readonly dominance: number;
    };

/** Availability status for a registered mood media asset. */
export type MoodMediaAssetStatus = 'ready' | 'generating' | 'failed';

/** Typed visual asset bound to a mood label and optional PAD anchor. */
export interface MoodMediaAsset {
  /** Stable asset identifier (used for persistence instead of expiring signed URLs). */
  readonly id?: string;
  /** Content digest (e.g. sha256) for deduplication and cache invalidation. */
  readonly contentHash?: string;
  /** Identity package version that produced this asset. */
  readonly identityVersion?: string;
  /** Media kind used for capability/static preference ordering. */
  readonly kind: MoodMediaKind;
  /** Asset location (https/http URL, relative path, or safe image data URI). */
  readonly url: string;
  /** Optional still image URL shown while a video/emote loads or under reduced motion. */
  readonly posterUrl?: string;
  /** Optional MIME type (e.g. `video/mp4`, `image/webp`). */
  readonly mimeType?: string;
  /** Whether a video or animated emote is intended to loop seamlessly. */
  readonly loop?: boolean;
  /** Optional clip duration in milliseconds for video/animated assets. */
  readonly durationMs?: number;
  /** Canonical or custom mood label (lowercased during matching). */
  readonly mood: string;
  /** Optional alternate mood names that resolve directly to this asset. */
  readonly aliases?: readonly string[];
  /** Optional PAD anchor coordinate in `[-1, 1]^3`; falls back to canonical mood anchor. */
  readonly padAnchor?: MoodPadPoint;
  /** Optional `[min, max]` intensity range in `[0, 1]` for mild vs intense variants. */
  readonly intensityRange?: readonly [number, number];
  /** Accessible description for host UIs rendering this asset. */
  readonly altText?: string;
  /** Optional face-consistency similarity score (`0..1`) from AvatarPipeline. */
  readonly driftScore?: number;
  /** Readiness state; only `'ready'` (or omitted) assets are selected at runtime. */
  readonly status?: MoodMediaAssetStatus;
  /** Arbitrary host-defined metadata (never used to carry per-user private state). */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Canonical mood-to-media manifest for one character identity. */
export interface MoodMediaManifest {
  readonly characterId: string;
  readonly version: number;
  readonly identityVersion?: string;
  readonly neutralAsset: MoodMediaAsset;
  readonly entries: readonly MoodMediaAsset[];
  readonly moodAliases?: Readonly<Record<string, string>>;
}

/** Runtime mood query passed into {@link resolveMoodMedia}. */
export interface MoodMediaQuery {
  readonly mood?: string;
  readonly pad?: MoodPadInput;
  readonly intensity?: number;
  readonly speaking?: boolean;
}

/** Options controlling deterministic resolution, static fallback, and anti-flicker dwell. */
export interface ResolveMoodMediaOptions {
  /** Preferred media kinds in priority order. Default: `['video', 'animated_emote', 'image', 'sprite']`. */
  readonly preferredKinds?: readonly MoodMediaKind[];
  /** When true (e.g. reduced motion or low bandwidth), resolves still images or `posterUrl` over video. */
  readonly preferStatic?: boolean;
  /** URLs known to have failed playback/loading on the client; skipped deterministically. */
  readonly excludeUrls?: ReadonlySet<string>;
  /** Maximum Euclidean PAD distance allowed for nearest-PAD matching. Default: `0.75`. */
  readonly padThreshold?: number;
  /** Previously active asset used for hysteresis / minimum-dwell anti-flicker protection. */
  readonly previousAsset?: MoodMediaAsset | null;
  /** Milliseconds elapsed since switching to `previousAsset`. */
  readonly elapsedSinceSwitchMs?: number;
  /** Minimum hold duration before non-exact PAD drift switches assets. Default: `1200`. */
  readonly minDwellMs?: number;
  /** Required PAD distance improvement over `previousAsset` before switching. Default: `0.12`. */
  readonly hysteresisMargin?: number;
}

/** Explicit explanation of how {@link resolveMoodMedia} chose the returned asset. */
export type MoodMediaMatchReason =
  | 'hysteresis_hold'
  | 'exact_mood'
  | 'nearest_pad'
  | 'neutral_fallback'
  | 'unavailable';

/** Deterministic output of {@link resolveMoodMedia}. */
export interface ResolvedMoodMedia {
  readonly asset: MoodMediaAsset | null;
  readonly matchReason: MoodMediaMatchReason;
  readonly requestedMood: string | null;
  readonly resolvedMood: string | null;
  readonly padDistance: number | null;
  readonly fallbackChain: readonly MoodMediaAsset[];
  readonly missingRequestedMood: boolean;
}

/** Per-mood inspection slot returned by {@link inspectMoodMediaCatalog}. */
export interface MoodMediaCatalogSlot {
  readonly mood: string;
  readonly label: string;
  readonly padAnchor: MoodPadPoint | null;
  readonly images: readonly MoodMediaAsset[];
  readonly videos: readonly MoodMediaAsset[];
  readonly animatedEmotes: readonly MoodMediaAsset[];
  readonly sprites: readonly MoodMediaAsset[];
  readonly hasImage: boolean;
  readonly hasVideo: boolean;
  readonly readyCount: number;
}

/** Static, privacy-safe persona mood-media catalog summary for inspector UIs. */
export interface MoodMediaCatalogSummary {
  readonly characterId: string;
  readonly version: number;
  readonly identityVersion?: string;
  readonly neutralAsset: MoodMediaAsset;
  readonly slots: readonly MoodMediaCatalogSlot[];
  readonly totalCanonicalMoods: number;
  readonly coveredMoodCount: number;
  readonly coveragePct: number;
  readonly missingMoods: readonly string[];
  readonly unverifiedCount: number;
  readonly failedCount: number;
}

/** Avatar binding mood metrics derived from a continuous PAD state. */
export interface DerivedAvatarMoodMetrics {
  readonly emotion: string;
  readonly intensity: number;
  readonly stress: number;
  readonly anger: number;
  readonly pad: MoodPadPoint;
}

/** Supported inputs for {@link normalizeMoodMediaManifest}. */
export type MoodMediaInputSource =
  | MoodMediaManifest
  | AvatarIdentityPackage
  | AvatarConfig
  | PersonaAvatarConfig;

// ---------------------------------------------------------------------------
// Canonical mood anchors & aliases
// ---------------------------------------------------------------------------

/** Canonical moods inspected by default in {@link inspectMoodMediaCatalog}. */
export const CANONICAL_AVATAR_MOODS = [
  'neutral',
  'happy',
  'amused',
  'excited',
  'hyped',
  'flirty',
  'empathetic',
  'focused',
  'curious',
  'skeptical',
  'deadpan',
  'existential',
  'sad',
  'fearful',
  'surprised',
  'shocked',
  'angry',
  'unhinged',
] as const;

/** Canonical PAD coordinates in `[-1, 1]^3` for standard moods. */
export const CANONICAL_MOOD_PAD_ANCHORS: Readonly<Record<string, MoodPadPoint>> = {
  neutral: { pleasure: 0.0, arousal: 0.0, dominance: 0.0 },
  happy: { pleasure: 0.72, arousal: 0.42, dominance: 0.35 },
  amused: { pleasure: 0.58, arousal: 0.25, dominance: 0.32 },
  excited: { pleasure: 0.76, arousal: 0.82, dominance: 0.45 },
  hyped: { pleasure: 0.68, arousal: 0.88, dominance: 0.55 },
  flirty: { pleasure: 0.64, arousal: 0.46, dominance: 0.28 },
  empathetic: { pleasure: 0.45, arousal: -0.05, dominance: -0.05 },
  focused: { pleasure: 0.15, arousal: 0.35, dominance: 0.42 },
  curious: { pleasure: 0.32, arousal: 0.48, dominance: 0.12 },
  skeptical: { pleasure: -0.22, arousal: 0.22, dominance: 0.38 },
  deadpan: { pleasure: -0.08, arousal: -0.42, dominance: 0.24 },
  existential: { pleasure: -0.35, arousal: -0.32, dominance: -0.38 },
  sad: { pleasure: -0.72, arousal: -0.45, dominance: -0.45 },
  fearful: { pleasure: -0.68, arousal: 0.68, dominance: -0.65 },
  surprised: { pleasure: 0.18, arousal: 0.84, dominance: -0.18 },
  shocked: { pleasure: -0.12, arousal: 0.92, dominance: -0.35 },
  angry: { pleasure: -0.74, arousal: 0.78, dominance: 0.62 },
  unhinged: { pleasure: -0.48, arousal: 0.95, dominance: 0.42 },
};

/** Default mood aliases bridging companion, broadcast, and GMI vocabularies. */
export const DEFAULT_MOOD_ALIASES: Readonly<Record<string, string>> = {
  smug: 'amused',
  playful: 'amused',
  heated: 'angry',
  furious: 'angry',
  'fired-up': 'hyped',
  analytical: 'focused',
  assertive: 'focused',
  thoughtful: 'curious',
  calm: 'neutral',
  anxious: 'fearful',
};

const DEFAULT_PREFERRED_KINDS: readonly MoodMediaKind[] = [
  'video',
  'animated_emote',
  'image',
  'sprite',
];

const STATIC_PREFERRED_KINDS: readonly MoodMediaKind[] = ['image', 'sprite'];

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const SAFE_IMAGE_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=\s]+$/i;

function extractUrlExtension(url: string): string {
  const qIdx = url.indexOf('?');
  const hIdx = url.indexOf('#');
  let end = url.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  const path = url.slice(0, end);
  const slashIdx = path.lastIndexOf('/');
  const dotIdx = path.lastIndexOf('.');
  if (dotIdx <= slashIdx || dotIdx === path.length - 1) return '';
  return path.slice(dotIdx + 1).toLowerCase();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < lo ? lo : n > hi ? hi : n;
}

function normalizeMoodKey(mood: string | undefined | null): string {
  return (mood ?? '').trim().toLowerCase();
}

/** Clamp a 3-axis affect coordinate cleanly into `[-1, 1]^3`. */
export function clampPadPoint(pad: MoodPadInput): MoodPadPoint {
  const rawValence =
    typeof pad.valence === 'number'
      ? pad.valence
      : typeof pad.pleasure === 'number'
        ? pad.pleasure
        : 0;
  return {
    pleasure: clamp(rawValence, -1, 1),
    arousal: clamp(pad.arousal, -1, 1),
    dominance: clamp(pad.dominance, -1, 1),
  };
}

/** Reject unsafe URL schemes (`javascript:`, `data:text/html`, inline SVG scripts). */
export function isSafeMoodMediaUrl(url: string | undefined | null): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return !trimmed.startsWith('//');
  }
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (SAFE_IMAGE_DATA_URI_RE.test(trimmed)) return true;
  return false;
}

/** Infer {@link MoodMediaKind} from MIME type or URL extension. */
export function inferMoodMediaKind(
  url: string,
  mimeType?: string,
  hint?: MoodMediaKind,
): MoodMediaKind {
  const mime = (mimeType ?? '').trim().toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'image/gif') return 'animated_emote';
  const ext = extractUrlExtension(url);
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (ext === 'gif') return 'animated_emote';
  if (hint) return hint;
  return 'image';
}

function padDistance(a: MoodPadPoint, b: MoodPadPoint): number {
  const dp = a.pleasure - b.pleasure;
  const da = a.arousal - b.arousal;
  const dd = a.dominance - b.dominance;
  return Math.sqrt(dp * dp + da * da + dd * dd);
}

/**
 * Derive live avatar mood binding metrics (`emotion`, `intensity`, `stress`, `anger`)
 * from a continuous PAD vector in `[-1, 1]^3`.
 */
export function padToAvatarMoodMetrics(rawPad: MoodPadInput): DerivedAvatarMoodMetrics {
  const pad = clampPadPoint(rawPad);
  const mag = Math.sqrt(
    pad.pleasure * pad.pleasure + pad.arousal * pad.arousal + pad.dominance * pad.dominance,
  );
  const intensity = Number(clamp(mag / Math.sqrt(3), 0, 1).toFixed(3));
  const negPleasure = Math.max(0, -pad.pleasure);
  const posArousal = Math.max(0, pad.arousal);
  const posDominance = Math.max(0, pad.dominance);

  const stress = Number(
    clamp(negPleasure * 0.65 + posArousal * 0.45 - posDominance * 0.15, 0, 1).toFixed(3),
  );
  const anger = Number(
    (pad.pleasure < -0.1 && pad.arousal > 0.05
      ? clamp(negPleasure * 0.55 + posArousal * 0.3 + posDominance * 0.35, 0, 1)
      : 0
    ).toFixed(3),
  );

  let emotion = 'neutral';
  if (mag >= 0.15) {
    let bestDist = Infinity;
    for (const mood of CANONICAL_AVATAR_MOODS) {
      if (mood === 'neutral') continue;
      const anchor = CANONICAL_MOOD_PAD_ANCHORS[mood];
      if (!anchor) continue;
      const d = padDistance(pad, anchor);
      if (d < bestDist) {
        bestDist = d;
        emotion = mood;
      }
    }
  }

  return { emotion, intensity, stress, anger, pad };
}

function sanitizeAsset(asset: MoodMediaAsset): MoodMediaAsset | null {
  if (!isSafeMoodMediaUrl(asset.url)) return null;
  const mood = normalizeMoodKey(asset.mood) || 'neutral';
  const posterUrl = asset.posterUrl && isSafeMoodMediaUrl(asset.posterUrl) ? asset.posterUrl.trim() : undefined;
  const padAnchor = asset.padAnchor ? clampPadPoint(asset.padAnchor) : undefined;
  const intensityRange: readonly [number, number] | undefined =
    asset.intensityRange &&
    asset.intensityRange.length === 2 &&
    Number.isFinite(asset.intensityRange[0]) &&
    Number.isFinite(asset.intensityRange[1])
      ? [
          clamp(Math.min(asset.intensityRange[0], asset.intensityRange[1]), 0, 1),
          clamp(Math.max(asset.intensityRange[0], asset.intensityRange[1]), 0, 1),
        ]
      : undefined;

  return {
    ...asset,
    url: asset.url.trim(),
    posterUrl,
    mood,
    kind: asset.kind ?? inferMoodMediaKind(asset.url, asset.mimeType),
    padAnchor,
    intensityRange,
    aliases: asset.aliases
      ? asset.aliases.map((a) => normalizeMoodKey(a)).filter(Boolean)
      : undefined,
    status: asset.status ?? 'ready',
  };
}

function isMoodMediaManifest(value: unknown): value is MoodMediaManifest {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'neutralAsset' in (value as Record<string, unknown>) &&
    Array.isArray((value as Record<string, unknown>).entries)
  );
}

function isAvatarIdentityPackage(value: unknown): value is AvatarIdentityPackage {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'characterId' in (value as Record<string, unknown>) &&
    'anchors' in (value as Record<string, unknown>) &&
    'identity' in (value as Record<string, unknown>)
  );
}

function isAvatarConfig(value: unknown): value is AvatarConfig {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'enabled' in (value as Record<string, unknown>) &&
    'runtimeMode' in (value as Record<string, unknown>)
  );
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/**
 * Normalize any AgentOS avatar representation (`MoodMediaManifest`,
 * `AvatarIdentityPackage`, `AvatarConfig`, or `PersonaAvatarConfig`) into one
 * canonical {@link MoodMediaManifest}.
 */
export function normalizeMoodMediaManifest(
  source: MoodMediaInputSource,
  fallbackCharacterId = 'default',
): MoodMediaManifest | null {
  if (isMoodMediaManifest(source)) {
    const neutral = sanitizeAsset({ ...source.neutralAsset, mood: 'neutral' });
    if (!neutral) return null;
    const entries: MoodMediaAsset[] = [];
    for (const raw of source.entries) {
      const clean = sanitizeAsset(raw);
      if (clean) entries.push(clean);
    }
    return {
      characterId: source.characterId || fallbackCharacterId,
      version: Math.max(1, Math.floor(source.version || 1)),
      identityVersion: source.identityVersion,
      neutralAsset: neutral,
      entries,
      moodAliases: source.moodAliases ? { ...source.moodAliases } : undefined,
    };
  }

  if (isAvatarConfig(source)) {
    if (source.moodMedia) {
      return normalizeMoodMediaManifest(source.moodMedia, fallbackCharacterId);
    }
    if (source.identityPackage) {
      return normalizeMoodMediaManifest(source.identityPackage, fallbackCharacterId);
    }
    const neutralUrl = source.anchors?.neutralPortrait;
    if (!isSafeMoodMediaUrl(neutralUrl)) return null;
    const neutralAsset: MoodMediaAsset = {
      id: `${fallbackCharacterId}:neutral:image`,
      kind: inferMoodMediaKind(neutralUrl),
      url: neutralUrl.trim(),
      mood: 'neutral',
      padAnchor: CANONICAL_MOOD_PAD_ANCHORS.neutral,
      status: 'ready',
    };
    return {
      characterId: fallbackCharacterId,
      version: 1,
      neutralAsset,
      entries: [neutralAsset],
    };
  }

  if (isAvatarIdentityPackage(source)) {
    if (source.moodMedia) {
      return normalizeMoodMediaManifest(source.moodMedia, source.characterId);
    }
    const neutralUrl = source.anchors?.neutralPortrait;
    if (!isSafeMoodMediaUrl(neutralUrl)) return null;
    const characterId = source.characterId || fallbackCharacterId;
    const neutralAsset: MoodMediaAsset = {
      id: `${characterId}:neutral:image`,
      identityVersion: source.id,
      kind: inferMoodMediaKind(neutralUrl),
      url: neutralUrl.trim(),
      mood: 'neutral',
      padAnchor: CANONICAL_MOOD_PAD_ANCHORS.neutral,
      altText: `${source.identity.displayName} neutral expression`,
      status: 'ready',
    };
    const entries: MoodMediaAsset[] = [neutralAsset];

    const sheet = source.anchors.expressionSheet;
    if (sheet && typeof sheet === 'object') {
      for (const rawMood of Object.keys(sheet)) {
        const url = Object.getOwnPropertyDescriptor(sheet, rawMood)?.value as string | undefined;
        const mood = normalizeMoodKey(rawMood);
        if (!mood || !isSafeMoodMediaUrl(url)) continue;
        if (mood === 'neutral' && url!.trim() === neutralAsset.url) continue;
        entries.push({
          id: `${characterId}:${mood}:image`,
          identityVersion: source.id,
          kind: inferMoodMediaKind(url!, undefined, 'image'),
          url: url!.trim(),
          mood,
          padAnchor: hasOwn(CANONICAL_MOOD_PAD_ANCHORS, mood)
            ? CANONICAL_MOOD_PAD_ANCHORS[mood]
            : undefined,
          altText: `${source.identity.displayName} ${mood} expression`,
          status: 'ready',
        });
      }
    }

    const emotes = source.anchors.animatedEmotes;
    if (emotes && typeof emotes === 'object') {
      for (const rawMood of Object.keys(emotes)) {
        const url = Object.getOwnPropertyDescriptor(emotes, rawMood)?.value as string | undefined;
        const mood = normalizeMoodKey(rawMood);
        if (!mood || !isSafeMoodMediaUrl(url)) continue;
        const kind = inferMoodMediaKind(url!, undefined, 'animated_emote');
        const matchingStill =
          sheet && typeof sheet === 'object'
            ? (Object.getOwnPropertyDescriptor(sheet, rawMood)?.value as string | undefined)
            : undefined;
        entries.push({
          id: `${characterId}:${mood}:${kind}`,
          identityVersion: source.id,
          kind,
          url: url!.trim(),
          posterUrl: isSafeMoodMediaUrl(matchingStill) ? matchingStill!.trim() : neutralAsset.url,
          loop: true,
          mood,
          padAnchor: hasOwn(CANONICAL_MOOD_PAD_ANCHORS, mood)
            ? CANONICAL_MOOD_PAD_ANCHORS[mood]
            : undefined,
          altText: `${source.identity.displayName} ${mood} animated emote`,
          status: 'ready',
        });
      }
    }

    return {
      characterId,
      version: 1,
      identityVersion: source.id,
      neutralAsset,
      entries,
    };
  }

  // PersonaAvatarConfig
  const personaAvatar = source as PersonaAvatarConfig;
  const moodMap = personaAvatar.moodToAvatarStateMap;
  const rawNeutral =
    (isSafeMoodMediaUrl(personaAvatar.sourceUrl) ? personaAvatar.sourceUrl : undefined) ??
    (moodMap && isSafeMoodMediaUrl(moodMap.neutral?.sourceUrl) ? moodMap.neutral?.sourceUrl : undefined);
  if (!rawNeutral) return null;

  const neutralAsset: MoodMediaAsset = {
    id: `${fallbackCharacterId}:neutral:image`,
    kind: inferMoodMediaKind(rawNeutral),
    url: rawNeutral.trim(),
    mood: 'neutral',
    padAnchor: CANONICAL_MOOD_PAD_ANCHORS.neutral,
    status: 'ready',
  };
  const entries: MoodMediaAsset[] = [neutralAsset];

  if (moodMap && typeof moodMap === 'object') {
    for (const rawMood of Object.keys(moodMap)) {
      const entry = moodMap[rawMood];
      const mood = normalizeMoodKey(rawMood);
      if (!mood || !entry || !isSafeMoodMediaUrl(entry.sourceUrl)) continue;
      const url = entry.sourceUrl!.trim();
      if (mood === 'neutral' && url === neutralAsset.url) continue;
      const kind = inferMoodMediaKind(url);
      entries.push({
        id: `${fallbackCharacterId}:${mood}:${kind}`,
        kind,
        url,
        posterUrl: kind === 'video' || kind === 'animated_emote' ? neutralAsset.url : undefined,
        loop: kind === 'video' || kind === 'animated_emote' ? true : undefined,
        mood,
        padAnchor: hasOwn(CANONICAL_MOOD_PAD_ANCHORS, mood)
          ? CANONICAL_MOOD_PAD_ANCHORS[mood]
          : undefined,
        status: 'ready',
      });
    }
  }

  return {
    characterId: fallbackCharacterId,
    version: 1,
    neutralAsset,
    entries,
  };
}

// ---------------------------------------------------------------------------
// Deterministic PAD-aware Resolver
// ---------------------------------------------------------------------------

function resolveCanonicalAlias(
  mood: string,
  manifestAliases?: Readonly<Record<string, string>>,
): string {
  const key = normalizeMoodKey(mood);
  if (!key) return '';
  if (manifestAliases && hasOwn(manifestAliases, key)) {
    return normalizeMoodKey(manifestAliases[key]);
  }
  if (hasOwn(DEFAULT_MOOD_ALIASES, key)) {
    return DEFAULT_MOOD_ALIASES[key];
  }
  return key;
}

function asStaticFallback(asset: MoodMediaAsset): MoodMediaAsset | null {
  if (asset.kind === 'image' || asset.kind === 'sprite') return asset;
  if (asset.posterUrl && isSafeMoodMediaUrl(asset.posterUrl)) {
    return {
      ...asset,
      id: asset.id ? `${asset.id}:poster` : undefined,
      kind: 'image',
      url: asset.posterUrl,
      posterUrl: undefined,
      loop: undefined,
    };
  }
  return null;
}

function isUsableAsset(
  asset: MoodMediaAsset,
  excludeUrls?: ReadonlySet<string>,
): boolean {
  if (asset.status && asset.status !== 'ready') return false;
  if (!isSafeMoodMediaUrl(asset.url)) return false;
  if (excludeUrls && excludeUrls.has(asset.url)) return false;
  return true;
}

function padAnchorOf(asset: MoodMediaAsset): MoodPadPoint | null {
  if (asset.padAnchor) return clampPadPoint(asset.padAnchor);
  const key = normalizeMoodKey(asset.mood);
  if (hasOwn(CANONICAL_MOOD_PAD_ANCHORS, key)) {
    return CANONICAL_MOOD_PAD_ANCHORS[key];
  }
  return null;
}

function intensityFitScore(asset: MoodMediaAsset, intensity: number | undefined): number {
  if (intensity === undefined || !Number.isFinite(intensity) || !asset.intensityRange) {
    return 0;
  }
  const x = clamp(intensity, 0, 1);
  const [lo, hi] = asset.intensityRange;
  if (x >= lo && x <= hi) return 1;
  const dist = x < lo ? lo - x : x - hi;
  return -dist;
}

function kindPriorityIndex(kind: MoodMediaKind, preferredKinds: readonly MoodMediaKind[]): number {
  const idx = preferredKinds.indexOf(kind);
  return idx === -1 ? preferredKinds.length + 1 : idx;
}

function sortCandidates(
  candidates: readonly MoodMediaAsset[],
  preferredKinds: readonly MoodMediaKind[],
  intensity: number | undefined,
  projectedUrls?: ReadonlySet<string>,
): MoodMediaAsset[] {
  return [...candidates].sort((a, b) => {
    const ka = kindPriorityIndex(a.kind, preferredKinds);
    const kb = kindPriorityIndex(b.kind, preferredKinds);
    if (ka !== kb) return ka - kb;

    const pa = projectedUrls && projectedUrls.has(a.url) ? 1 : 0;
    const pb = projectedUrls && projectedUrls.has(b.url) ? 1 : 0;
    if (pa !== pb) return pa - pb;

    const ia = intensityFitScore(a, intensity);
    const ib = intensityFitScore(b, intensity);
    if (ia !== ib) return ib - ia;

    const da = a.driftScore ?? -1;
    const db = b.driftScore ?? -1;
    if (da !== db) return db - da;

    const idA = a.id ?? a.url;
    const idB = b.id ?? b.url;
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

function buildFallbackChain(
  primary: MoodMediaAsset | null,
  sameMoodAlts: readonly MoodMediaAsset[],
  neutralAsset: MoodMediaAsset,
  excludeUrls?: ReadonlySet<string>,
): MoodMediaAsset[] {
  const seen = new Set<string>();
  const chain: MoodMediaAsset[] = [];
  const push = (a: MoodMediaAsset | null | undefined) => {
    if (!a || seen.has(a.url) || !isUsableAsset(a, excludeUrls)) return;
    seen.add(a.url);
    chain.push(a);
  };
  push(primary);
  if (primary && primary.kind !== 'image' && primary.posterUrl) {
    push(asStaticFallback(primary));
  }
  for (const alt of sameMoodAlts) push(alt);
  push(neutralAsset);
  return chain;
}

/**
 * Pure, synchronous, deterministic mood-to-media resolver.
 *
 * Resolution order:
 * 1. Exact mood match (including aliases), respecting `preferredKinds` / `preferStatic`
 * 2. Nearest PAD match within `padThreshold` (with `minDwellMs` + `hysteresisMargin` anti-flicker hold)
 * 3. Neutral fallback (`manifest.neutralAsset`, or best usable fallback / `'unavailable'` if none usable)
 *
 * Never performs network I/O or triggers media generation.
 */
export function resolveMoodMedia(
  manifest: MoodMediaManifest,
  query: MoodMediaQuery,
  opts: ResolveMoodMediaOptions = {},
): ResolvedMoodMedia {
  const preferStatic = Boolean(opts.preferStatic);
  const preferredKinds = preferStatic
    ? STATIC_PREFERRED_KINDS
    : (opts.preferredKinds && opts.preferredKinds.length > 0
        ? opts.preferredKinds
        : DEFAULT_PREFERRED_KINDS);
  const excludeUrls = opts.excludeUrls;
  const threshold = opts.padThreshold ?? 0.75;
  const minDwellMs = opts.minDwellMs ?? 1200;
  const hysteresisMargin = opts.hysteresisMargin ?? 0.12;

  const rawRequestedMood = normalizeMoodKey(query.mood);
  const aliasedMood = rawRequestedMood
    ? resolveCanonicalAlias(rawRequestedMood, manifest.moodAliases)
    : '';
  const queryPad = query.pad
    ? clampPadPoint(query.pad)
    : (aliasedMood && hasOwn(CANONICAL_MOOD_PAD_ANCHORS, aliasedMood)
        ? CANONICAL_MOOD_PAD_ANCHORS[aliasedMood]
        : null);

  const neutralResolved = preferStatic
    ? (asStaticFallback(manifest.neutralAsset) ?? manifest.neutralAsset)
    : manifest.neutralAsset;

  // Build candidate pool, applying static projection when preferStatic is active.
  // Track projected video/emote posters separately so usable native still images
  // always rank ahead of projected posters regardless of inherited driftScore.
  const pool: MoodMediaAsset[] = [];
  const seenKey = new Set<string>();
  const nativeUrls = new Set<string>();
  const projectedUrls = new Set<string>();
  const addCandidate = (raw: MoodMediaAsset) => {
    const isProjected = preferStatic && raw.kind !== 'image' && raw.kind !== 'sprite';
    const candidate = preferStatic ? asStaticFallback(raw) : raw;
    if (!candidate || !isUsableAsset(candidate, excludeUrls)) return;
    if (!preferredKinds.includes(candidate.kind)) return;
    if (!isProjected) {
      nativeUrls.add(candidate.url);
      projectedUrls.delete(candidate.url);
    } else if (!nativeUrls.has(candidate.url)) {
      projectedUrls.add(candidate.url);
    }
    const dedup = `${candidate.mood}|${candidate.kind}|${candidate.url}`;
    if (seenKey.has(dedup)) return;
    seenKey.add(dedup);
    pool.push(candidate);
  };
  for (const entry of manifest.entries) addCandidate(entry);
  addCandidate(manifest.neutralAsset);

  const prevUsable =
    opts.previousAsset &&
    isUsableAsset(opts.previousAsset, excludeUrls) &&
    preferredKinds.includes(opts.previousAsset.kind)
      ? opts.previousAsset
      : null;

  // 1. Exact mood match (exact raw key, aliased key, or asset alias)
  if (rawRequestedMood) {
    const exactMatches = pool.filter((asset) => {
      const m = normalizeMoodKey(asset.mood);
      if (m === rawRequestedMood || m === aliasedMood) return true;
      if (asset.aliases && asset.aliases.some((al) => al === rawRequestedMood || al === aliasedMood)) {
        return true;
      }
      return false;
    });

    if (exactMatches.length > 0) {
      const ranked = sortCandidates(exactMatches, preferredKinds, query.intensity, projectedUrls);
      const chosen = ranked[0]!;
      const chosenAnchor = padAnchorOf(chosen);
      const dist = queryPad && chosenAnchor ? Number(padDistance(queryPad, chosenAnchor).toFixed(4)) : 0;
      return {
        asset: chosen,
        matchReason: 'exact_mood',
        requestedMood: rawRequestedMood,
        resolvedMood: chosen.mood,
        padDistance: dist,
        fallbackChain: buildFallbackChain(chosen, ranked.slice(1), neutralResolved, excludeUrls),
        missingRequestedMood: false,
      };
    }
  }

  // 2. Nearest PAD match (with anti-flicker dwell + hysteresis against previousAsset)
  if (queryPad) {
    // Check dwell hold before switching via continuous PAD drift
    if (
      prevUsable &&
      typeof opts.elapsedSinceSwitchMs === 'number' &&
      opts.elapsedSinceSwitchMs >= 0 &&
      opts.elapsedSinceSwitchMs < minDwellMs
    ) {
      const prevAnchor = padAnchorOf(prevUsable);
      const prevDist = prevAnchor ? Number(padDistance(queryPad, prevAnchor).toFixed(4)) : null;
      return {
        asset: prevUsable,
        matchReason: 'hysteresis_hold',
        requestedMood: rawRequestedMood || null,
        resolvedMood: prevUsable.mood,
        padDistance: prevDist,
        fallbackChain: buildFallbackChain(prevUsable, [], neutralResolved, excludeUrls),
        missingRequestedMood: Boolean(rawRequestedMood && prevUsable.mood !== rawRequestedMood && prevUsable.mood !== aliasedMood),
      };
    }

    const scored: Array<{ asset: MoodMediaAsset; dist: number }> = [];
    for (const candidate of pool) {
      const anchor = padAnchorOf(candidate);
      if (!anchor) continue;
      const dist = padDistance(queryPad, anchor);
      if (dist <= threshold) {
        scored.push({ asset: candidate, dist });
      }
    }

    if (scored.length > 0) {
      scored.sort((a, b) => {
        if (Math.abs(a.dist - b.dist) > 1e-4) return a.dist - b.dist;
        const ka = kindPriorityIndex(a.asset.kind, preferredKinds);
        const kb = kindPriorityIndex(b.asset.kind, preferredKinds);
        if (ka !== kb) return ka - kb;
        const pa = projectedUrls.has(a.asset.url) ? 1 : 0;
        const pb = projectedUrls.has(b.asset.url) ? 1 : 0;
        if (pa !== pb) return pa - pb;
        const ia = intensityFitScore(a.asset, query.intensity);
        const ib = intensityFitScore(b.asset, query.intensity);
        if (ia !== ib) return ib - ia;
        const da = a.asset.driftScore ?? -1;
        const db = b.asset.driftScore ?? -1;
        if (da !== db) return db - da;
        const idA = a.asset.id ?? a.asset.url;
        const idB = b.asset.id ?? b.asset.url;
        return idA < idB ? -1 : idA > idB ? 1 : 0;
      });

      const best = scored[0]!;
      // Hysteresis margin: keep previousAsset if it's still within threshold and not beaten by hysteresisMargin
      if (prevUsable && prevUsable.url !== best.asset.url) {
        const prevAnchor = padAnchorOf(prevUsable);
        if (prevAnchor) {
          const prevDist = padDistance(queryPad, prevAnchor);
          if (prevDist <= threshold && prevDist - best.dist < hysteresisMargin) {
            return {
              asset: prevUsable,
              matchReason: 'hysteresis_hold',
              requestedMood: rawRequestedMood || null,
              resolvedMood: prevUsable.mood,
              padDistance: Number(prevDist.toFixed(4)),
              fallbackChain: buildFallbackChain(prevUsable, [best.asset], neutralResolved, excludeUrls),
              missingRequestedMood: Boolean(rawRequestedMood),
            };
          }
        }
      }

      const sameMoodAlts = sortCandidates(
        pool.filter((a) => a.mood === best.asset.mood && a.url !== best.asset.url),
        preferredKinds,
        query.intensity,
        projectedUrls,
      );
      return {
        asset: best.asset,
        matchReason: 'nearest_pad',
        requestedMood: rawRequestedMood || null,
        resolvedMood: best.asset.mood,
        padDistance: Number(best.dist.toFixed(4)),
        fallbackChain: buildFallbackChain(best.asset, sameMoodAlts, neutralResolved, excludeUrls),
        missingRequestedMood: Boolean(rawRequestedMood && best.asset.mood !== rawRequestedMood && best.asset.mood !== aliasedMood),
      };
    }
  }

  // 3. Neutral fallback (apply full readiness and excludeUrls eligibility checks)
  const neutralPadDist = queryPad
    ? Number(padDistance(queryPad, CANONICAL_MOOD_PAD_ANCHORS.neutral).toFixed(4))
    : null;

  if (isUsableAsset(neutralResolved, excludeUrls)) {
    return {
      asset: neutralResolved,
      matchReason: 'neutral_fallback',
      requestedMood: rawRequestedMood || null,
      resolvedMood: neutralResolved.mood,
      padDistance: neutralPadDist,
      fallbackChain: buildFallbackChain(neutralResolved, [], neutralResolved, excludeUrls),
      missingRequestedMood: Boolean(rawRequestedMood && rawRequestedMood !== 'neutral'),
    };
  }

  if (pool.length > 0) {
    const rankedFallback = sortCandidates(pool, preferredKinds, query.intensity, projectedUrls);
    const fallbackAsset = rankedFallback[0]!;
    const fallbackAnchor = padAnchorOf(fallbackAsset);
    const fallbackPadDist =
      queryPad && fallbackAnchor
        ? Number(padDistance(queryPad, fallbackAnchor).toFixed(4))
        : null;
    return {
      asset: fallbackAsset,
      matchReason: 'neutral_fallback',
      requestedMood: rawRequestedMood || null,
      resolvedMood: fallbackAsset.mood,
      padDistance: fallbackPadDist,
      fallbackChain: buildFallbackChain(fallbackAsset, rankedFallback.slice(1), neutralResolved, excludeUrls),
      missingRequestedMood: Boolean(rawRequestedMood && rawRequestedMood !== fallbackAsset.mood),
    };
  }

  return {
    asset: null,
    matchReason: 'unavailable',
    requestedMood: rawRequestedMood || null,
    resolvedMood: null,
    padDistance: neutralPadDist,
    fallbackChain: [],
    missingRequestedMood: Boolean(rawRequestedMood),
  };
}

// ---------------------------------------------------------------------------
// Static Persona Catalog Inspector
// ---------------------------------------------------------------------------

function titleCaseMood(mood: string): string {
  return mood
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Export a static, privacy-safe inspection catalog of a persona's mood-to-media
 * mappings for studio matrices, editors, and QA views.
 *
 * Exposes only static persona asset metadata — never per-user live mood state.
 */
export function inspectMoodMediaCatalog(
  manifest: MoodMediaManifest,
  canonicalMoods: readonly string[] = CANONICAL_AVATAR_MOODS,
): MoodMediaCatalogSummary {
  const orderedMoods: string[] = [];
  const seenMoods = new Set<string>();
  const addMood = (m: string) => {
    const key = normalizeMoodKey(m);
    if (!key || seenMoods.has(key)) return;
    seenMoods.add(key);
    orderedMoods.push(key);
  };

  for (const m of canonicalMoods) addMood(m);
  addMood('neutral');
  for (const entry of manifest.entries) addMood(entry.mood);

  // Deduplicate neutral asset if already listed in entries
  const allAssets: MoodMediaAsset[] = [];
  const seenAsset = new Set<string>();
  const pushAsset = (a: MoodMediaAsset) => {
    const k = `${normalizeMoodKey(a.mood)}|${a.kind}|${a.url}`;
    if (seenAsset.has(k)) return;
    seenAsset.add(k);
    allAssets.push(a);
  };
  pushAsset({ ...manifest.neutralAsset, mood: 'neutral' });
  for (const entry of manifest.entries) pushAsset(entry);

  let unverifiedCount = 0;
  let failedCount = 0;
  for (const a of allAssets) {
    if (a.status === 'failed') failedCount += 1;
    if (a.driftScore === undefined && a.mood !== 'neutral') unverifiedCount += 1;
  }

  const canonicalSet = new Set(canonicalMoods.map((m) => normalizeMoodKey(m)).filter(Boolean));
  const missingMoods: string[] = [];
  let coveredMoodCount = 0;

  const slots: MoodMediaCatalogSlot[] = orderedMoods.map((mood) => {
    const matching = allAssets.filter((a) => normalizeMoodKey(a.mood) === mood);
    const images = matching.filter((a) => a.kind === 'image');
    const videos = matching.filter((a) => a.kind === 'video');
    const animatedEmotes = matching.filter((a) => a.kind === 'animated_emote');
    const sprites = matching.filter((a) => a.kind === 'sprite');
    const readyCount = matching.filter((a) => !a.status || a.status === 'ready').length;

    if (canonicalSet.has(mood)) {
      if (readyCount > 0) {
        coveredMoodCount += 1;
      } else {
        missingMoods.push(mood);
      }
    }

    return {
      mood,
      label: titleCaseMood(mood),
      padAnchor: hasOwn(CANONICAL_MOOD_PAD_ANCHORS, mood)
        ? CANONICAL_MOOD_PAD_ANCHORS[mood]
        : (matching[0]?.padAnchor ?? null),
      images,
      videos,
      animatedEmotes,
      sprites,
      hasImage: images.some((a) => !a.status || a.status === 'ready'),
      hasVideo:
        videos.some((a) => !a.status || a.status === 'ready') ||
        animatedEmotes.some((a) => !a.status || a.status === 'ready'),
      readyCount,
    };
  });

  const totalCanonicalMoods = canonicalSet.size;
  const coveragePct =
    totalCanonicalMoods > 0 ? Math.round((coveredMoodCount / totalCanonicalMoods) * 100) : 100;

  return {
    characterId: manifest.characterId,
    version: manifest.version,
    identityVersion: manifest.identityVersion,
    neutralAsset: manifest.neutralAsset,
    slots,
    totalCanonicalMoods,
    coveredMoodCount,
    coveragePct,
    missingMoods,
    unverifiedCount,
    failedCount,
  };
}
