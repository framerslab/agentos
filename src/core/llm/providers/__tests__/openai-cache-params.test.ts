/**
 * @fileoverview Capability-table tests for the fail-closed OpenAI
 * prompt-cache retention helper and the quad-mode prompt_cache_key
 * resolver (spec batch-1 C2).
 */
import { describe, it, expect } from 'vitest';
import {
  resolveOpenAiCacheRetentionParams,
  resolvePromptCacheKey,
  type OpenAiCacheRetention,
} from '../openai-cache-params.js';
import { createHash } from 'node:crypto';

describe('resolveOpenAiCacheRetentionParams', () => {
  it.each(['gpt-6.3-astra', 'gpt-6.3-astra-healthcare'])('uses the Astra cache settings for %s', (model) => {
    expect(resolveOpenAiCacheRetentionParams(model, '30m')).toEqual({ prompt_cache_options: { ttl: '30m' } });
    expect(resolveOpenAiCacheRetentionParams(model, '24h')).toEqual({ prompt_cache_retention: '24h' });
    expect(resolveOpenAiCacheRetentionParams(model, 'in_memory')).toBeNull();
    expect(resolveOpenAiCacheRetentionParams(`${model}-unknown`, '24h')).toBeNull();
  });

  it.each([
    ['gpt-5.6',            '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-5.6-sol',        '30m',       { prompt_cache_options: { ttl: '30m' } }],
    // Re-probed 2026-09-10: the 5.6 family is NOT ttl-exclusive — 24h is
    // accepted (HTTP 200); only in_memory is refused ("compatible only with
    // 24h extended prompt caching").
    ['gpt-5.6',            '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.6',            'in_memory', null],
    ['gpt-5.6-sol',        '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.6-sol',        'in_memory', null],
    // Shipped siblings that were previously on no cache list at all.
    ['gpt-5.6-terra',      '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-5.6-terra',      '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.6-terra',      'in_memory', null],
    ['gpt-5.6-luna',       '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-5.6-luna',       '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.6-luna',       'in_memory', null],
    ['gpt-5.5',            '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.5',            'in_memory', null],
    ['gpt-5.5-pro',        'in_memory', null],
    ['gpt-5.5-pro',        '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.4',            '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.4',            'in_memory', { prompt_cache_retention: 'in_memory' }],
    ['gpt-5',              '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5-codex',        '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-5.1-codex',      'in_memory', { prompt_cache_retention: 'in_memory' }],
    ['gpt-4.1',            'in_memory', { prompt_cache_retention: 'in_memory' }],
    ['gpt-4.1-2025-04-14', '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-4o',             '24h',       null],
    ['gpt-4o-mini',        'in_memory', null],
    // GPT-6 (live-probed 2026-09-10): the first family to accept BOTH wire
    // surfaces — ttl 30m AND retention 24h — while still rejecting in_memory
    // ("This model is compatible only with 24h extended prompt caching").
    ['gpt-6-astra',            '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-6-astra',            '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-6-astra',            'in_memory', null],
    ['gpt-6-astra-2026-09-03', '24h',       { prompt_cache_retention: '24h' }],
    // Live-probed 2026-11-17 on chat.completions: gpt-6.2-sol, gpt-6.2-astra
    // and gpt-6-luna answered 200 to `prompt_cache_options: {ttl: '30m'}` and
    // to retention 24h, and 400 to in_memory. Before, all three were on no
    // list, so every retention a caller asked for was dropped.
    ['gpt-6.2-sol',            '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-6.2-sol',            '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-6.2-sol',            'in_memory', null],
    ['gpt-6.2-astra',          '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-6.2-astra',          '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-6.2-astra',          'in_memory', null],
    ['gpt-6-luna',             '30m',       { prompt_cache_options: { ttl: '30m' } }],
    ['gpt-6-luna',             '24h',       { prompt_cache_retention: '24h' }],
    ['gpt-6-luna',             'in_memory', null],
    // An unprobed sibling must NOT be admitted by a bare `gpt-6` prefix.
    ['gpt-6-hypothetical', '30m',       null],
    ['gpt-6-hypothetical', '24h',       null],
    ['gpt-6-astrax',       '24h',       null], // non-snapshot suffix must not match
    ['gpt-5.5',            '30m',       null],
    ['gpt-5.4x',           '24h',       null], // non-snapshot suffix must not match
  ] as Array<[string, OpenAiCacheRetention, unknown]>)(
    '%s + %s → %j',
    (model, requested, expected) => {
      expect(resolveOpenAiCacheRetentionParams(model, requested)).toEqual(expected);
    },
  );
});

describe('resolvePromptCacheKey', () => {
  const expectedAuto = 'agentos:' + createHash('sha256').update('s-1').digest('hex').slice(0, 16);

  it('absent and false omit the key', () => {
    expect(resolvePromptCacheKey(undefined, 's-1')).toBeUndefined();
    expect(resolvePromptCacheKey(false, 's-1')).toBeUndefined();
  });

  it('auto derives a hashed key from the session id', () => {
    expect(resolvePromptCacheKey('auto', 's-1')).toBe(expectedAuto);
    expect(resolvePromptCacheKey('auto', 's-1')).not.toContain('s-1');
  });

  it('auto without a session id omits', () => {
    expect(resolvePromptCacheKey('auto', undefined)).toBeUndefined();
    expect(resolvePromptCacheKey('auto', '   ')).toBeUndefined();
  });

  it('explicit strings pass verbatim; empty-after-trim omits', () => {
    expect(resolvePromptCacheKey('k-explicit', 's-1')).toBe('k-explicit');
    expect(resolvePromptCacheKey('  k  ', 's-1')).toBe('k');
    expect(resolvePromptCacheKey('   ', 's-1')).toBeUndefined();
  });
});
