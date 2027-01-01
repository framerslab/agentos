/**
 * Allow five minutes for transcription plus one millisecond per 100 audio bytes for the upload, rounded up.
 * @internal
 */
export function transcriptionLimitMs(audioBytes: number): number {
  return 300_000 + Math.ceil(audioBytes / 100);
}
