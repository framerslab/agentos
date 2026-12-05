/** A recording's container, audio track, codec or decoder was unavailable. */
export class UnreadableAudioError extends Error {
  constructor(readonly reason: 'container' | 'no_audio' | 'unsupported_codec' | 'cannot_decode') {
    super(`the recording cannot be read (${reason})`);
    this.name = 'UnreadableAudioError';
  }
}
