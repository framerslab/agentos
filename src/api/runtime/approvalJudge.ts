import type { ResolvedJudgeLlm } from '../../core/llm/providers/judge-config.js';
import { bracedText } from '../../safety/validation/jsonText.js';
import type { GenerateTextOptions, TokenUsage } from '../generateText.js';

type JudgeRequest = {
  judge: ResolvedJudgeLlm;
  system: string;
  prompt: string;
  threshold: number;
  onUsage?: (usage: TokenUsage, failed: boolean) => void;
} & Pick<GenerateTextOptions, 'apiKey' | 'baseUrl' | 'budget'>;

/** A judge's answer as it wrote it: every field is kept, so a check after the approval reads the whole of it. */
type JudgeDecision = { approved: boolean; confidence: number; reasoning?: unknown; [field: string]: unknown };

/**
 * Asks the selected judge and returns null if the call fails or its answer is not a decision at the required
 * confidence: a boolean `approved` and a number `confidence` that is at least `threshold`. A threshold that is not a
 * number passes nothing.
 */
export async function askApprovalJudge(request: JudgeRequest): Promise<JudgeDecision | null> {
  try {
    const { judge, system, prompt, threshold, onUsage, ...route } = request;
    const { generateText } = await import('../generateText.js');
    const result = await generateText({
      ...route,
      model: judge.model,
      provider: judge.provider,
      system,
      prompt,
      temperature: 0.1,
      ...(onUsage && { __onFailedUsage: (usage: TokenUsage) => onUsage(usage, true) }),
      ...(judge.effort !== undefined ? { effort: judge.effort } : {}),
    });

    onUsage?.(result.usage, false);
    const json = bracedText(result.text);
    if (!json) return null;
    const decision = JSON.parse(json);
    const decided = typeof decision?.approved === 'boolean' && typeof decision.confidence === 'number';
    return decided && decision.confidence >= threshold ? decision : null;
  } catch {
    return null;
  }
}
