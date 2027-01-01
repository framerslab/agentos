/**
 * Allow five minutes for transcription plus one millisecond per 100 audio bytes for the upload, rounded up. Audio of
 * unknown size gets the five minutes.
 * @internal
 */
export function transcriptionLimitMs(audioBytes: number): number {
  return 300_000 + (audioBytes > 0 ? Math.ceil(audioBytes / 100) : 0);
}
