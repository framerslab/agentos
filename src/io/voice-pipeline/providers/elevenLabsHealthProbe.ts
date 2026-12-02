/** Health probe result, with optional HTTP refusal details for key classification. */
export interface ElevenLabsHealthProbeResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  body?: string;
  retryAfter?: string | null;
}

/** Check an ElevenLabs credential against the user endpoint with a bounded request time. */
export async function probeElevenLabsKey(apiKey: string): Promise<ElevenLabsHealthProbeResult> {
  const start = Date.now();
  const res = await fetch('https://api.elevenlabs.io/v1/user', {
    headers: { 'xi-api-key': apiKey },
    signal: AbortSignal.timeout(1000),
  });
  const latencyMs = Date.now() - start;
  if (res.ok) return { ok: true, status: res.status, latencyMs };
  return {
    ok: false,
    status: res.status,
    latencyMs,
    body: await res.text().catch(() => ''),
    retryAfter: res.headers.get('retry-after'),
  };
}
