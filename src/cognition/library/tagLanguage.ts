import { detectLanguageTrigram } from '../nlp/ai_utilities/trigram-language-profiles.js';

/** Returns the text's top language code from the trigram detector, or `und` for undetermined text. */
export function tagLanguageOf(text: string): string {
  const [result] = detectLanguageTrigram(text, { maxCandidates: 1 });
  return result.language;
}
