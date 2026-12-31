import type { ResolvedJudgeLlm } from '../../core/llm/providers/judge-config.js';
import { bracedText } from '../../safety/validation/jsonText.js';
import type { GenerateTextOptions } from '../generateText.js';

type JudgeRequest = {
  judge: ResolvedJudgeLlm;
  system: string;
  prompt: string;
  threshold: number;
} & Pick<GenerateTextOptions, 'apiKey' | 'baseUrl'>;

/**
 * Asks the selected judge and returns null if the call fails or its answer is not a decision at the required
 * confidence: a boolean `approved` and a number `confidence`. `reasoning` is kept when the judge gave it as text.
 */
export async function askApprovalJudge(
  request: JudgeRequest,
): Promise<{ approved: boolean; confidence: number; reasoning?: string } | null> {
  try {
    const { judge, system, prompt, threshold, ...route } = request;
    const { generateText } = await import('../generateText.js');
    const result = await generateText({
      ...route,
      model: judge.model,
      provider: judge.provider,
      system,
      prompt,
      temperature: 0.1,
      ...(judge.effort !== undefined ? { effort: judge.effort } : {}),
    });

    const json = bracedText(result.text);
    if (!json) return null;
    const decision = JSON.parse(json);
    if (typeof decision.approved !== 'boolean' || typeof decision.confidence !== 'number' || decision.confidence < threshold) {
      return null;
    }
    const { approved, confidence, reasoning } = decision;
    return { approved, confidence, ...(typeof reasoning === 'string' ? { reasoning } : {}) };
  } catch {
    return null;
  }
}
