/** The catalog source registered for an agent built through the wiki resolver. */
export interface WikiPrompt {
  recallCatalog: boolean;
  readOperatorIndex(): Promise<string>;
  operatorIndex?: string;
}

const prompts = new WeakMap<object, WikiPrompt>();

export function shareWikiPrompt(options: object, prompt: WikiPrompt): void {
  prompts.set(options, prompt);
}

export function wikiPromptOf(options: object): WikiPrompt | undefined {
  return prompts.get(options);
}
