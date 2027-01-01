/**
 * @fileoverview An IUtilityAI implementation that primarily uses Large Language Models (LLMs)
 * via an AIModelProviderManager to perform its tasks. For tasks not suited to LLMs,
 * it may provide basic fallbacks or indicate non-support.
 *
 * @module backend/agentos/nlp/ai_utilities/LLMUtilityAI
 * @see ./IUtilityAI.ts
 * @see ../../core/llm/providers/AIModelProviderManager.ts
 */

import {
  IUtilityAI,
  UtilityAIConfigBase,
  ParseJsonOptions,
  SummarizationOptions,
  ClassificationOptions,
  ClassificationResult,
  ClassificationScore,
  KeywordExtractionOptions,
  TokenizationOptions,
  StemmingOptions,
  SimilarityOptions,
  SentimentAnalysisOptions,
  SentimentResult,
  LanguageDetectionOptions,
  LanguageDetectionResult,
  TextNormalizationOptions,
  NGramOptions,
  ReadabilityOptions,
  ReadabilityResult,
} from './IUtilityAI';
import { AIModelProviderManager } from '../../../core/llm/providers/AIModelProviderManager';
import { ModelCompletionOptions, ChatMessage } from '../../../core/llm/providers/IProvider';
import { openAIReasoningRoom } from '../../../core/llm/providers/implementations/openaiModelFamilies';
import { IPromptEngineUtilityAI, ModelTargetInfo } from '../../../core/llm/IPromptEngine';
import { ConversationMessage as Message, MessageRole } from '../../../core/conversation/ConversationMessage';
import { GMIError, GMIErrorCode } from '../../../core/utils/errors.js';
import { uuidv4 } from '../../../core/utils/uuid';
import { checkValue, type SchemaCheck } from '../../../core/utils/schemaChecks';
import { targetSchemaChecks } from './targetSchemaChecks';
import { parseReplyJson } from './replyJson';
import { StatisticalUtilityAI } from './StatisticalUtilityAI';
import { createContentSafeConsole } from '../../../core/logging/contentSafeConsole.js';

/** This module's fixed diagnostic origin; no runtime name enters telemetry. */
const console = createContentSafeConsole('utility_ai');

/**
 * A number in a reply: a number, or a string that holds one (`"0.8"`); `NaN` for anything else, `null`, a boolean,
 * an empty string and a list included, so a field the reply left out or wrote as something else never reads as 0 or 1.
 */
function replyNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
}

/** The fewest tokens a summary's reply is held to, and the most; `methodOptions.maxTokens` comes before both. */
const SUMMARY_TOKENS_MIN = 500;
const SUMMARY_TOKENS_MAX = 4000;
/** The tokens a summary asked for as a count of sentences gets for each sentence. */
const SUMMARY_TOKENS_PER_SENTENCE = 60;

/** A number held to `min` to `max`. */
function within(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * A word list of a sentiment reply as the entries `SentimentResult` holds: a string becomes `{ token }`, an object
 * with a string `token` keeps it and a numeric `score`, and anything else is left out. A value that is not a list
 * holds no entry.
 */
function replyTokens(value: unknown): Array<{ token: string; score?: number }> {
  if (!Array.isArray(value)) return [];
  const entries: Array<{ token: string; score?: number }> = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim() !== '') entries.push({ token: item });
      continue;
    }
    const token = item && typeof item === 'object' ? (item as { token?: unknown }).token : undefined;
    if (typeof token !== 'string' || token.trim() === '') continue;
    const score = replyNumber((item as { score?: unknown }).score);
    entries.push(Number.isFinite(score) ? { token, score } : { token });
  }
  return entries;
}

export interface LLMUtilityAIConfig extends UtilityAIConfigBase {
  llmProviderManager: AIModelProviderManager; // Must be injected
  defaultModelId?: string; // Default model for various utility tasks if not specified per task
  defaultProviderId?: string; // Default provider if modelId doesn't specify one

  // Task-specific model preferences:
  summarizationModelId?: string;
  classificationModelId?: string;
  keywordModelId?: string;
  sentimentModelId?: string;
  languageDetectionModelId?: string;
  /**
   * The model a direct `parseJsonSafe()` call repairs with when it names no `llmModelIdForFix`. The task methods
   * (classifyText, analyzeSentiment and the others) repair a reply on the model and provider the call ran on.
   */
  jsonFixerModelId?: string;
  semanticSimilarityModelId?: string;
  /** The model normalizeText() calls, in any language; `defaultModelId` unless given. */
  textNormalizationModelId?: string;
  readabilityEstimationModelId?: string;
}

export class LLMUtilityAI implements IUtilityAI, IPromptEngineUtilityAI {
  public readonly utilityId: string;
  private config!: LLMUtilityAIConfig;
  private llmProviderManager!: AIModelProviderManager;
  private isInitialized: boolean = false;
  /** The lexicon an explicit `lexicon_based` sentiment call scores with, built at the first such call. */
  private sentimentLexicon?: Promise<StatisticalUtilityAI>;

  constructor(utilityId?: string) {
    this.utilityId = utilityId || `llm-utility-${uuidv4()}`;
  }

  public async initialize(config: LLMUtilityAIConfig): Promise<void> { // Config type is now specific
    if (this.isInitialized) {
        console.warn(`LLMUtilityAI (ID: ${this.utilityId}) already initialized. Re-initializing.`);
    }
    if (!config.llmProviderManager) {
      throw new GMIError("LLMUtilityAI requires an AIModelProviderManager instance in its configuration.", GMIErrorCode.CONFIG_ERROR, { utilityId: this.utilityId });
    }
    this.config = config;
    this.llmProviderManager = config.llmProviderManager;
    // The lexicon is built again from this configuration at the next lexicon call.
    this.sentimentLexicon = undefined;
    this.isInitialized = true;
    console.log(`LLMUtilityAI (ID: ${this.utilityId}) initialized.`);
  }

  private ensureInitialized(): void {
    if (!this.isInitialized) {
      throw new GMIError(`${this.utilityId} not initialized. Call initialize() first.`, GMIErrorCode.NOT_INITIALIZED);
    }
  }

  /**
   * The provider a task call names: its `providerId`, else `methodOptions.providerId`. Undefined leaves the choice to
   * {@link getModelAndProvider}: `defaultProviderId`, else the part of the model id before a slash.
   */
  private static callProviderId(options?: { providerId?: string; methodOptions?: Record<string, any> }): string | undefined {
    const fromMethodOptions = options?.methodOptions?.providerId;
    return options?.providerId || (typeof fromMethodOptions === 'string' && fromMethodOptions ? fromMethodOptions : undefined);
  }

  /**
   * The prompt of one JSON repair. With a `targetSchema` it names the schema and, when the text parsed and failed it,
   * the schema's errors, so the repair can supply what the value lacks; without one it asks for valid JSON alone.
   */
  private static jsonRepairPrompt(
    text: string,
    targetSchema: ParseJsonOptions['targetSchema'],
    schemaErrors: readonly unknown[],
  ): string {
    const textToFix = text.substring(0, 2000); // Limit length of potentially broken JSON
    if (!targetSchema) {
      return `The following text is supposed to be a valid JSON object but failed to parse. Please correct it and return ONLY the valid JSON object. If it's unrecoverable or not JSON, return an empty JSON object {}. Text to fix:\n\n${textToFix}`;
    }
    const failure =
      schemaErrors.length > 0
        ? `It parsed and failed the schema with these errors: ${JSON.stringify(schemaErrors).substring(0, 1000)}`
        : 'It failed to parse.';
    return `The following text is supposed to be valid JSON that satisfies this JSON Schema: ${JSON.stringify(targetSchema).substring(0, 2000)}\n${failure}\nPlease correct it and return ONLY the valid JSON. If it's unrecoverable or not JSON, return an empty JSON object {}. Text to fix:\n\n${textToFix}`;
  }

  /**
   * Makes a task call that answers JSON and parses the reply as {@link parseJsonSafe} reads it, inside a Markdown code
   * fence too. A reply that does not parse is sent back once for repair to the model and provider the call ran on, so
   * the repair never lands on a provider that does not serve the model.
   */
  private async callForJson<T>(
    prompt: string,
    systemPrompt: string,
    taskHint: string,
    modelId: string | undefined,
    providerId: string | undefined,
    completionOptions: Partial<ModelCompletionOptions> & Record<string, any>,
  ): Promise<{ responseText: string; parsed: T | null }> {
    const target = this.getModelAndProvider(modelId, providerId);
    const responseText = await this.makeLLMCall(prompt, systemPrompt, taskHint, target.modelId, target.providerId, completionOptions);
    const parsed = await this.parseJsonSafe<T>(responseText, {
      attemptFixWithLLM: true,
      llmModelIdForFix: target.modelId,
      llmProviderIdForFix: target.providerId,
    });
    return { responseText, parsed };
  }

  private getModelAndProvider(taskSpecificModelId?: string, taskSpecificProviderId?: string): {modelId: string, providerId: string} {
      const modelId = taskSpecificModelId || this.config.defaultModelId;
      const providerId = taskSpecificProviderId || this.config.defaultProviderId;

      if (!modelId) throw new GMIError("LLMUtilityAI: No modelId configured for task or as default.", GMIErrorCode.CONFIG_ERROR);
      // ProviderId can sometimes be inferred by AIModelProviderManager if modelId includes it (e.g., "openai/gpt-6.2-sol")
      // but explicit is better if available.
      if (!providerId && !modelId.includes('/')) {
          throw new GMIError(`LLMUtilityAI: No providerId configured for model '${modelId}' and cannot be inferred.`, GMIErrorCode.CONFIG_ERROR);
      }
      // If modelId is like "openai/gpt-6.2-sol", providerId can be extracted if not explicitly given.
      // AIModelProviderManager should handle this.
      return { modelId, providerId: providerId || modelId.split('/')[0] };
  }

  /**
   * Sends one prompt to a task's model and answers the reply's text. `answerTokens` is the room the reply itself needs,
   * 1,024 unless given: a GPT-6 model counts its reasoning against the cap too, so it runs at low effort
   * with room for that on top (`openAIReasoningRoom`). A `maxTokens` or an `effort` in the options, as a caller's
   * `methodOptions` may name, comes first.
   */
  private async makeLLMCall(
    prompt: string,
    systemPrompt: string | undefined,
    taskHint: string,
    modelId?: string,
    providerId?: string,
    completionOptions?: Partial<ModelCompletionOptions> & { answerTokens?: number }
  ): Promise<string> {
    this.ensureInitialized();
    const { modelId: effectiveModelId, providerId: effectiveProviderId } = this.getModelAndProvider(modelId, providerId);
    const provider = this.llmProviderManager.getProvider(effectiveProviderId);
    const canGenerate = provider && typeof (provider as any).generate === 'function';
    const canGenerateCompletion = provider && typeof (provider as any).generateCompletion === 'function';
    if (!canGenerate && !canGenerateCompletion) {
      throw new GMIError(
        `Provider '${effectiveProviderId}' is not initialized or does not support generation.`,
        GMIErrorCode.PROVIDER_NOT_FOUND
      );
    }

    const { answerTokens = 1024, ...namedOptions } = completionOptions ?? {};
    const finalOptions: Record<string, any> = {
      temperature: 0.3,
      ...openAIReasoningRoom(effectiveModelId, answerTokens),
      ...namedOptions,
    };
    if(systemPrompt){
        // Pass as messages if provider.generate supports it, or prepend to prompt
        // This depends on IProvider.generate signature. Assuming it takes full prompt string for now.
        // A more robust way is to use chat-like messages if IProvider.generate takes ModelChatMessage[]
    }

    // Prefer generateCompletion (chat-style) if available; fall back to raw generate.
    if (canGenerateCompletion) {
      const messages: ChatMessage[] = [];
      if (systemPrompt) {
        messages.push({ role: 'system', content: systemPrompt });
      }
      messages.push({ role: 'user', content: prompt });

      const completionResult = await (provider as any).generateCompletion(
        effectiveModelId,
        messages,
        finalOptions,
      );
      const choice = completionResult?.choices?.[0];
      const content = choice?.message?.content ?? (choice as any)?.text;
      if (!content) {
        throw new GMIError(
          `LLM call for ${taskHint} returned no content or failed.`,
          GMIErrorCode.PROVIDER_ERROR,
          { modelId: effectiveModelId },
        );
      }
      return typeof content === 'string' ? content.trim() : String(content);
    }

    const fullPromptForGenerate = systemPrompt ? `${systemPrompt}\n\nUser: ${prompt}\n\nAssistant:` : prompt;
    const generator = provider as any;
    const result = await generator.generate(effectiveModelId, fullPromptForGenerate, finalOptions);

    if (!result.choices || result.choices.length === 0 || !result.choices[0].text) {
      throw new GMIError(`LLM call for ${taskHint} returned no content or failed.`, GMIErrorCode.PROVIDER_ERROR, { modelId: effectiveModelId });
    }
    return result.choices[0].text.trim();
  }

  public async summarize(textToSummarize: string, options?: SummarizationOptions): Promise<string> {
    this.ensureInitialized();
    const method = options?.method || 'abstractive_llm';
    if (method !== 'abstractive_llm' && method !== 'key_points_llm') {
      throw new GMIError(`LLMUtilityAI only supports 'abstractive_llm' or 'key_points_llm' for summarization. Requested: ${method}`, GMIErrorCode.NOT_SUPPORTED);
    }

    // A number above 0 up to 1 is a share of the text's length, and a larger number a count of sentences.
    const desiredLength = options?.desiredLength;
    let lengthInstruction = "a summary of medium length";
    if (desiredLength === 'short') lengthInstruction = "a very short, concise summary (1-2 sentences)";
    else if (desiredLength === 'long') lengthInstruction = "a detailed, longer summary (multiple paragraphs if needed)";
    else if (typeof desiredLength === 'number') {
        if (desiredLength <=1 && desiredLength > 0) lengthInstruction = `a summary about ${Math.round(desiredLength * 100)}% of the original length`;
        else if (desiredLength > 1) lengthInstruction = `a summary of about ${desiredLength} sentences`;
    }

    const styleInstruction = method === 'key_points_llm' ? "as a list of key bullet points" : "as prose";
    const systemPrompt = `Summarize the following text as ${lengthInstruction}, written ${styleInstruction}. Focus on the main ideas and key information.`;
    const textSent = textToSummarize.substring(0, options?.maxInputLength || 8000); // Limit input for safety

    // Room for the length asked: SUMMARY_TOKENS_PER_SENTENCE tokens a sentence for a count, a token a character of the
    // text sent for a share, held to SUMMARY_TOKENS_MIN to SUMMARY_TOKENS_MAX, so a longer summary never gets less room.
    const room =
      typeof desiredLength !== 'number' || !(desiredLength > 0)
        ? 0
        : desiredLength <= 1
          ? Math.ceil(desiredLength * textSent.length)
          : Math.ceil(desiredLength * SUMMARY_TOKENS_PER_SENTENCE);
    return this.makeLLMCall(
      textSent,
      systemPrompt,
      'summarization',
      options?.modelId || this.config.summarizationModelId,
      LLMUtilityAI.callProviderId(options),
      { answerTokens: Math.min(SUMMARY_TOKENS_MAX, Math.max(SUMMARY_TOKENS_MIN, room)), ...options?.methodOptions }
    );
  }

  /**
   * The JSON the text holds, read as StatisticalUtilityAI reads it (`parseReplyJson`: the text as it is, else inside
   * the first Markdown code fence it holds, backticks inside a sentence opening none, with a language tag or none and
   * with words before or after it, up to the first later line that starts with as many backticks as opened the fence or
   * more), then a check against `targetSchema` with Ajv when given, as StatisticalUtilityAI checks it: the standard
   * formats checked, a keyword or a format Ajv does not know passed over, and a value coerced to the type its schema
   * names where it can (`targetSchemaChecks`). With `attemptFixWithLLM`, a text that fails either is sent for repair,
   * up to `maxRepairAttempts` times (1 unless it is a whole number of 1 or more), each repair on the text the last one
   * answered, whose answer is read the same way, on `llmModelIdForFix` (else `jsonFixerModelId`, else `defaultModelId`)
   * and `llmProviderIdForFix` (else `defaultProviderId`). A repair request names `targetSchema` when given, and the
   * schema's errors when the text parsed and failed it. Answers `null` when no repair parses and passes the schema, or
   * a repair call fails. No text can pass a `targetSchema` that Ajv cannot compile, that takes the draft-07
   * meta-schema's `$id` or that is marked `$async`: the call answers `null` at once, with a warning, and asks for no
   * repair.
   */
  public async parseJsonSafe<T = any>(jsonString: string, options?: ParseJsonOptions<T>): Promise<T | null> {
    this.ensureInitialized();
    let validate: SchemaCheck | undefined;
    if (options?.targetSchema) {
      try {
        validate = targetSchemaChecks.check(options.targetSchema);
      } catch (schemaError: any) {
        console.warn(`LLMUtilityAI (${this.utilityId}): targetSchema does not compile (${schemaError?.message ?? schemaError}); no text can pass it.`);
        return null;
      }
    }
    try {
      const parsed = parseReplyJson(jsonString);
      if (!validate) return parsed as T;
      const checked = checkValue(validate, parsed);
      if (!checked.valid) {
        const validationErrors = Array.isArray(validate.errors) ? validate.errors : [];
        console.warn(`LLMUtilityAI (${this.utilityId}): Parsed JSON failed schema validation.`, validationErrors);
        throw new GMIError("Parsed JSON failed schema validation.", GMIErrorCode.VALIDATION_ERROR, { errors: validationErrors });
      }
      return checked.value as T;
    } catch (parseError) {
      if (options?.attemptFixWithLLM) {
        console.warn(`LLMUtilityAI (${this.utilityId}): Standard JSON parsing failed for input (length ${jsonString.length}). Attempting LLM fix.`);
        // A count that is not a whole number of 1 or more, Infinity included, is read as 1, so replies that never
        // parse cannot buy repairs without end.
        const requested = Number(options.maxRepairAttempts);
        const attempts = Number.isInteger(requested) && requested >= 1 ? requested : 1;
        let textToFix = jsonString;
        // The schema errors of the text being repaired, when it parsed and failed targetSchema.
        let schemaErrors: unknown[] =
          parseError instanceof GMIError && parseError.code === GMIErrorCode.VALIDATION_ERROR && Array.isArray(parseError.details?.errors)
            ? parseError.details.errors
            : [];
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          let fixedJsonString: string;
          try {
            const fixPrompt = LLMUtilityAI.jsonRepairPrompt(textToFix, options.targetSchema, schemaErrors);
            fixedJsonString = await this.makeLLMCall(
              fixPrompt,
              "You are an expert JSON correction assistant. Output only valid JSON.",
              'json_fix',
              options.llmModelIdForFix || this.config.jsonFixerModelId,
              options.llmProviderIdForFix,
              { temperature: 0.0, answerTokens: Math.min(4000, Math.max(500, textToFix.length * 2)) } // Give enough tokens for fixed output
            );
          } catch (fixLlmError: any) {
            console.error(`LLMUtilityAI (${this.utilityId}): LLM call to fix JSON failed: ${fixLlmError.message}`);
            return null;
          }
          let reparsed: unknown;
          try {
            reparsed = parseReplyJson(fixedJsonString);
          } catch {
            console.error(`LLMUtilityAI (${this.utilityId}): Failed to parse LLM-fixed JSON string.`, { textLength: fixedJsonString.length });
            textToFix = fixedJsonString;
            schemaErrors = [];
            continue;
          }
          if (!validate) return reparsed as T;
          const checked = checkValue(validate, reparsed);
          if (!checked.valid) {
            const validationErrors = Array.isArray(validate.errors) ? validate.errors : [];
            console.warn(`LLMUtilityAI (${this.utilityId}): LLM-fixed JSON failed schema validation.`, validationErrors);
            textToFix = fixedJsonString;
            schemaErrors = validationErrors;
            continue;
          }
          return checked.value as T;
        }
        return null;
      }
      console.log(`LLMUtilityAI (${this.utilityId}): JSON parsing failed and LLM fix not attempted or failed.`, { textLength: jsonString.length });
      return null;
    }
  }


  public async classifyText(textToClassify: string, options: ClassificationOptions): Promise<ClassificationResult> {
    this.ensureInitialized();
    const systemPrompt = `Classify the following text into one or more of these classes: [${options.candidateClasses.join(', ')}].
Respond with ONLY a JSON object with "bestClass" (string or array of strings if multiLabel=${!!options.multiLabel}), "confidence" (float 0-1, or array of floats for multiLabel), and optionally "allScores" (array of {classLabel: string, score: float}).`;

    const { responseText, parsed } = await this.callForJson<Partial<ClassificationResult>>(
      textToClassify,
      systemPrompt,
      'classification',
      options.modelId || this.config.classificationModelId,
      LLMUtilityAI.callProviderId(options),
      { temperature: 0.2, responseFormat: { type: "json_object" }, ...options.methodOptions }
    );
    const reply = (parsed ?? {}) as { bestClass?: unknown; confidence?: unknown; allScores?: unknown };
    // A class is a name, or a list of names that is empty when the reply names none. A confidence is a number or a
    // list of them, each held to 0 to 1.
    const bestClass = reply.bestClass;
    const classes: unknown[] = typeof bestClass === 'string' ? [bestClass] : Array.isArray(bestClass) ? bestClass : [];
    const rawConfidence = reply.confidence;
    const confidenceList = Array.isArray(rawConfidence);
    const confidences = (Array.isArray(rawConfidence) ? rawConfidence : [rawConfidence]).map((value: unknown) => replyNumber(value));
    if (
      (typeof bestClass !== 'string' && !Array.isArray(bestClass)) ||
      !classes.every((name) => typeof name === 'string' && name.trim() !== '') ||
      !confidences.every((value) => Number.isFinite(value))
    ) {
      throw new GMIError("Failed to parse valid classification from LLM response.", GMIErrorCode.PARSING_ERROR, { responseText });
    }
    const names = classes as string[];
    const held = confidences.map((value) => within(value, 0, 1));
    // The reply's scores that name a class and hold a number, held to 0 to 1.
    const allScores: ClassificationScore[] = [];
    const replyScores: unknown[] = Array.isArray(reply.allScores) ? reply.allScores : [];
    for (const entry of replyScores) {
      if (!entry || typeof entry !== 'object') continue;
      const classLabel = (entry as { classLabel?: unknown }).classLabel;
      const score = replyNumber((entry as { score?: unknown }).score);
      if (typeof classLabel === 'string' && classLabel.trim() !== '' && Number.isFinite(score)) {
        allScores.push({ classLabel, score: within(score, 0, 1) });
      }
    }
    return {
      bestClass: typeof bestClass === 'string' ? bestClass : names,
      confidence: confidenceList ? held : held[0],
      // Without a usable score in the reply, a chosen class scores its confidence (0.5 when a list has none for it)
      // and every other candidate 0.1.
      allScores:
        allScores.length > 0
          ? allScores
          : options.candidateClasses.map((classLabel) => {
              const at = names.indexOf(classLabel);
              return { classLabel, score: at === -1 ? 0.1 : confidenceList ? (held[at] ?? 0.5) : held[0] };
            }),
    };
  }

  public async extractKeywords(textToAnalyze: string, options?: KeywordExtractionOptions): Promise<string[]> {
    this.ensureInitialized();
    const maxKeywords = options?.maxKeywords || 5;
    // The json_object response format makes a provider answer an object, so the list travels under a key.
    const systemPrompt = `Extract the top ${maxKeywords} most important keywords or keyphrases (each phrase 1-4 words long) from the following text.
Respond with ONLY a JSON object with one key, "keywords", whose value is an array of strings, e.g., {"keywords": ["keyword1", "keyphrase two"]}.`;

    const { responseText, parsed } = await this.callForJson<{ keywords?: unknown } | unknown[]>(
      textToAnalyze,
      systemPrompt,
      'keyword_extraction',
      options?.modelId || this.config.keywordModelId,
      LLMUtilityAI.callProviderId(options),
      { temperature: 0.3, responseFormat: { type: "json_object" }, ...options?.methodOptions }
    );
    // A bare array is read too, for a provider that does not hold to the response format.
    const list = Array.isArray(parsed) ? parsed : parsed?.keywords;
    if (!Array.isArray(list)) {
      console.warn('LLMUtilityAI: Keyword extraction did not return a valid array, returning empty.', { textLength: responseText.length });
      return [];
    }
    return list.filter((keyword): keyword is string => typeof keyword === 'string').slice(0, maxKeywords);
  }

  public async analyzeSentiment(text: string, options?: SentimentAnalysisOptions): Promise<SentimentResult> {
    this.ensureInitialized();
    // An explicit lexicon method scores with a statistical lexicon and makes no model call. The promise is stored
    // before any await, so concurrent first calls share one instance; each call forwards its own options. A relative
    // lexicon file is read under this utility's resourcePath.
    if (options?.method === 'lexicon_based') {
      this.sentimentLexicon ??= (async () => {
        const utility = new StatisticalUtilityAI(`${this.utilityId}-sentiment`);
        await utility.initialize({
          defaultLanguage: this.config.defaultLanguage || 'en',
          ...(this.config.resourcePath ? { resourcePath: this.config.resourcePath } : {}),
        });
        return utility;
      })();
      return (await this.sentimentLexicon).analyzeSentiment(text, options);
    }
    const systemPrompt = `Analyze the sentiment of the following text.
Respond with ONLY a JSON object containing "score" (float, -1.0 to 1.0, where -1 is very negative, 1 is very positive), "polarity" ("positive", "negative", or "neutral"), and optionally "intensity" (float 0-1). Provide "positiveTokens" and "negativeTokens" as arrays of strings if identifiable.`;

    const { responseText, parsed } = await this.callForJson<Partial<SentimentResult>>(
      text,
      systemPrompt,
      'sentiment_analysis',
      options?.modelId || this.config.sentimentModelId,
      LLMUtilityAI.callProviderId(options),
      { temperature: 0.3, responseFormat: { type: "json_object" }, ...options?.methodOptions }
    );
    const reply = (parsed ?? {}) as {
      score?: unknown;
      polarity?: unknown;
      comparative?: unknown;
      intensity?: unknown;
      positiveTokens?: unknown;
      negativeTokens?: unknown;
      neutralTokens?: unknown;
    };
    const rawScore = replyNumber(reply.score);
    if (!Number.isFinite(rawScore)) {
        throw new GMIError("Failed to parse valid sentiment from LLM response.", GMIErrorCode.PARSING_ERROR, { responseText });
    }
    const score = within(rawScore, -1, 1);
    // The reply's polarity, in any letter case, when it is one of the three; otherwise the one its score gives, at the
    // 0.05 marks StatisticalUtilityAI uses.
    const named = typeof reply.polarity === 'string' ? reply.polarity.trim().toLowerCase() : '';
    const polarity: SentimentResult['polarity'] =
      named === 'positive' || named === 'negative' || named === 'neutral'
        ? named
        : score >= 0.05 ? 'positive' : score <= -0.05 ? 'negative' : 'neutral';
    const comparative = replyNumber(reply.comparative);
    const intensity = replyNumber(reply.intensity);
    return {
      score,
      polarity,
      comparative: Number.isFinite(comparative) ? comparative : score,
      intensity: Number.isFinite(intensity) ? within(intensity, 0, 1) : Math.abs(score),
      positiveTokens: replyTokens(reply.positiveTokens),
      negativeTokens: replyTokens(reply.negativeTokens),
      neutralTokens: replyTokens(reply.neutralTokens),
    };
  }

  public async detectLanguage(text: string, options?: LanguageDetectionOptions): Promise<LanguageDetectionResult[]> {
    this.ensureInitialized();
    const maxCandidates = options?.maxCandidates || 1;
    // The json_object response format makes a provider answer an object, so the list travels under a key.
    const systemPrompt = `Detect the language of the following text.
Respond with ONLY a JSON object with one key, "languages", whose value is an array of objects, each with "language" (BCP-47 code like "en-US", "es", "zh-CN") and "confidence" (float 0-1), sorted by confidence, e.g., {"languages": [{"language": "en", "confidence": 0.98}]}. Limit to ${maxCandidates} result(s). If unsure, return an empty array or a guess with low confidence.`;

    const { responseText, parsed } = await this.callForJson<{ languages?: unknown } | unknown[]>(
      text.substring(0, 1000), // Send a decent sample for detection
      systemPrompt,
      'language_detection',
      options?.modelId || this.config.languageDetectionModelId,
      LLMUtilityAI.callProviderId(options),
      { temperature: 0.1, responseFormat: { type: "json_object" }, ...options?.methodOptions }
    );
    // A bare array is read too, for a provider that does not hold to the response format.
    const list = Array.isArray(parsed) ? parsed : parsed?.languages;
    if (!Array.isArray(list)) {
        console.warn('LLMUtilityAI: Language detection did not return valid array, returning unknown.', { textLength: responseText.length });
        return [{ language: 'und', confidence: 0.1 }]; // 'und' for undetermined
    }
    // An entry without a language code, or with a confidence that is not a number, is passed over. A number written
    // as a string is read as that number; null, a boolean, an empty string or a list is no number. A confidence is
    // held to 0 to 1.
    return list
      .map((entry) => ({ language: entry?.language, confidence: replyNumber(entry?.confidence) }))
      .filter((entry): entry is LanguageDetectionResult =>
        typeof entry.language === 'string' && entry.language !== '' && Number.isFinite(entry.confidence))
      .map((entry) => ({ language: entry.language, confidence: within(entry.confidence, 0, 1) }))
      .slice(0, maxCandidates);
  }

  // --- Methods typically better suited for statistical approaches or basic JS ---
  public async tokenize(text: string, options?: TokenizationOptions): Promise<string[]> {
    this.ensureInitialized(); // Basic check
    // LLM for tokenization is overkill and often not what's meant by "tokenize" in NLP context.
    // This provides a very basic JS-based word/sentence tokenization as a fallback.
    // For BPE or other subword tokenization, one would use a dedicated tokenizer model/library.
    if(options?.type === 'subword_bpe' && options.modelId) {
        console.warn(`LLMUtilityAI (${this.utilityId}): Subword BPE tokenization with model '${options.modelId}' requested. This implementation provides basic word/sentence tokenization only. For BPE, use a dedicated tokenizer.`);
        // Fall through to basic word tokenization.
    }

    let processedText = text;
    if (options?.toLowerCase !== false) processedText = processedText.toLowerCase(); // Default true
    
    // Basic punctuation removal for word tokenization, less aggressive for sentence.
    if (options?.type !== 'sentence' && options?.removePunctuation !== false) { // Default true for words
        processedText = processedText.replace(/[.,/#!$%^&*;:{}=\-_`~()?"]/g, " "); // Keep apostrophes for contractions
    } else if (options?.type === 'sentence' && options?.removePunctuation === true) { // Only if explicitly true for sentences
        processedText = processedText.replace(/[!?"]/g, "."); // Normalize sentence enders for easier splitting, remove quotes
    }


    if (options?.type === 'sentence') {
      const sentences: string[] = [];
      let start = 0;
      for (const marks of processedText.matchAll(/[.!?]+/g)) {
        const end = marks.index! + marks[0].length;
        if (marks.index! > start) sentences.push(processedText.slice(start, end).trim());
        start = end;
      }
      return sentences.length ? sentences : [processedText.trim()].filter(Boolean);
    }
    // Default to word tokenization
    return processedText.split(/\s+/).map(s => s.trim()).filter(Boolean);
  }

  public async stemTokens(tokens: string[], _options?: StemmingOptions): Promise<string[]> {
    this.ensureInitialized();
    console.warn(`LLMUtilityAI (${this.utilityId}): Stemming is an algorithmic task. This LLM-based utility will return original tokens. Use StatisticalUtilityAI for stemming.`);
    return tokens;
  }

  public async calculateSimilarity(text1: string, text2: string, options?: SimilarityOptions): Promise<number> {
    this.ensureInitialized();
    const method = options?.method || 'llm_semantic'; // Default to LLM for semantic if not specified
    if (method !== 'llm_semantic') {
        throw new GMIError(`LLMUtilityAI currently only supports 'llm_semantic' for similarity. Requested: ${method}. Use StatisticalUtilityAI for other methods.`, GMIErrorCode.NOT_SUPPORTED);
    }

    const systemPrompt = `Rate the semantic similarity of the following two texts on a scale from 0.0 (completely different) to 1.0 (semantically identical).
Respond with ONLY a JSON object: {"similarityScore": float_value_between_0_and_1}.`;
    const combinedText = `Text 1: ${text1}\n\nText 2: ${text2}`;

    const { responseText, parsed } = await this.callForJson<{similarityScore: number}>(
        combinedText,
        systemPrompt,
        'semantic_similarity',
        options?.llmModelId || this.config.semanticSimilarityModelId,
        options?.llmProviderId,
        {temperature: 0.1, responseFormat: { type: "json_object" } }
    );
    // A number, or a string that holds one, held to 0 to 1.
    const similarity = replyNumber(parsed?.similarityScore);
    if (Number.isFinite(similarity)) {
        return within(similarity, 0, 1);
    }
    throw new GMIError("Failed to parse valid similarity score from LLM.", GMIErrorCode.PARSING_ERROR, { responseText });
  }

  public async normalizeText(text: string, options?: TextNormalizationOptions): Promise<string> {
    this.ensureInitialized();
    // LLM-based normalization can be powerful for complex cases but slower.
    let instructions = "Normalize the following text according to these rules: ";
    if (options?.toLowerCase !== false) instructions += "Convert to lowercase. ";
    if (options?.expandContractions) instructions += "Expand common contractions (e.g., 'don't' to 'do not'). ";
    if (options?.removePunctuation) instructions += "Remove punctuation unless it's essential for meaning (like in numbers or acronyms). ";
    if (options?.stripHtml) instructions += "Remove HTML tags. ";
    if (options?.replaceNumbersWith !== undefined) {
        instructions += options.replaceNumbersWith === null ? "Remove all numbers. " : `Replace all numbers with the placeholder '${options.replaceNumbersWith}'. `;
    }
    // Stop word removal and stemming are generally too rule-based for reliable LLM execution without very specific prompting.

    const systemPrompt = instructions + "\nReturn only the fully normalized text.";
    return this.makeLLMCall(
        text,
        systemPrompt,
        'text_normalization',
        this.config.textNormalizationModelId, // Else defaultModelId, in any language
        undefined, // Provider: defaultProviderId
        {temperature: 0.0}
    );
  }

  public async generateNGrams(tokens: string[], options: NGramOptions): Promise<Record<number, string[][]>> {
    this.ensureInitialized();
    // This is purely algorithmic, LLM not suitable.
    console.warn(`LLMUtilityAI (${this.utilityId}): N-gram generation is algorithmic. Returning basic JS implementation. Use StatisticalUtilityAI for more robust version.`);
    const nValues = Array.isArray(options.n) ? options.n : [options.n];
    const result: Record<number, string[][]> = {};
    nValues.forEach(n => {
      if (n <= 0) { result[n] = []; return; }
      const ngrams: string[][] = [];
      const limit = options.includePartial ? tokens.length : tokens.length - n + 1;
      for (let i = 0; i < limit; i++) {
        const ngram = tokens.slice(i, i + n);
        if (!options.includePartial && ngram.length < n) continue;
        if(ngram.length > 0) ngrams.push(ngram);
      }
      result[n] = ngrams;
    });
    return result;
  }

  public async calculateReadability(text: string, options: ReadabilityOptions): Promise<ReadabilityResult> {
    this.ensureInitialized();
    const systemPrompt = `Estimate the readability of the following text using the concept of the ${options.formula} score.
Respond with ONLY a JSON object with "score" (float, the estimated score), "interpretation" (string, a brief explanation of what the score means), and optionally "gradeLevel" (string, e.g., "Approx. Grade 8").
Text: "${text.substring(0, 1500)}..."`; // Send a substantial sample

    const { responseText, parsed } = await this.callForJson<Partial<ReadabilityResult>>(
        text, // Full text for estimation
        systemPrompt,
        'readability_estimation',
        this.config.readabilityEstimationModelId || this.config.defaultModelId,
        undefined,
        { temperature: 0.1, responseFormat: { type: "json_object" } }
    );
    // A number, or a string that holds one; null and a boolean are no score.
    const score = replyNumber(parsed?.score);
    if (parsed && Number.isFinite(score)) {
      return {
        score,
        interpretation: String(parsed.interpretation || "LLM-based estimation."),
        gradeLevel: parsed.gradeLevel ? String(parsed.gradeLevel) : undefined,
      };
    }
    throw new GMIError("Failed to parse valid readability estimation from LLM.", GMIErrorCode.PARSING_ERROR, { responseText });
  }

  private formatConversationHistory(messages: ReadonlyArray<Message>): string {
    return messages
      .map(message => {
        const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
        return `${message.role.toUpperCase()}: ${text}`;
      })
      .join('\n');
  }

  private formatRagContext(
    context: string | ReadonlyArray<{ source: string; content: string; relevance?: number }>
  ): { serialized: string; sources: string[] } {
    if (typeof context === 'string') {
      return { serialized: context, sources: [] };
    }
    const sources: string[] = [];
    const serialized = context
      .map(entry => {
        sources.push(entry.source);
        const relevance = entry.relevance !== undefined ? ` (relevance ${entry.relevance})` : '';
        return `Source: ${entry.source}${relevance}\n${entry.content}`;
      })
      .join('\n---\n');
    return { serialized, sources };
  }

  public async summarizeConversationHistory(
    messages: ReadonlyArray<Message>,
    targetTokenCount: number,
    modelInfo: Readonly<ModelTargetInfo>,
    preserveImportantMessages?: boolean
  ): Promise<{ summaryMessages: Message[]; originalTokenCount: number; finalTokenCount: number; messagesSummarized: number }> {
    this.ensureInitialized();
    const serializedHistory = this.formatConversationHistory(messages);
    const guidance = preserveImportantMessages
      ? 'Preserve critical tasks, open questions, and decisions verbatim when possible.'
      : 'Focus on outcomes and next steps.';
    const systemPrompt = `You are assisting an AgentOS orchestrator. Summarize the following conversation history for ${modelInfo.promptFormatType || 'the target model'} in approximately ${targetTokenCount} tokens. ${guidance}`;

    const summaryText = (
      await this.makeLLMCall(
        serializedHistory,
        systemPrompt,
        'conversation_summary',
        this.config.summarizationModelId,
        this.config.defaultProviderId,
        { answerTokens: Math.max(256, targetTokenCount), temperature: 0.2 }
      )
    ).trim();

    const summaryMessage: Message = {
      id: `summary-${uuidv4()}`,
      role: MessageRole.SUMMARY,
      content: summaryText,
      timestamp: Date.now(),
      metadata: {
        modificationInfo: {
          strategy: 'summarized',
          originalMessageCount: messages.length,
        },
      },
    };

    return {
      summaryMessages: [summaryMessage],
      originalTokenCount: serializedHistory.length,
      finalTokenCount: summaryText.length,
      messagesSummarized: messages.length,
    };
  }

  public async summarizeRAGContext(
    context: string | ReadonlyArray<{ source: string; content: string; relevance?: number }>,
    targetTokenCount: number,
    modelInfo: Readonly<ModelTargetInfo>,
    preserveSourceAttribution?: boolean
  ): Promise<{ summary: string; originalTokenCount: number; finalTokenCount: number; preservedSources?: string[] }> {
    this.ensureInitialized();
    const { serialized, sources } = this.formatRagContext(context);
    const systemPrompt = `You are assisting an AgentOS retrieval pipeline. Summarize the provided knowledge context for ${modelInfo.promptFormatType || 'the downstream model'} in approximately ${targetTokenCount} tokens. Preserve key facts and cite source names inline when appropriate.`;

    const summaryText = (
      await this.makeLLMCall(
        serialized,
        systemPrompt,
        'rag_context_summary',
        this.config.summarizationModelId,
        this.config.defaultProviderId,
        { answerTokens: Math.max(256, targetTokenCount), temperature: 0.2 }
      )
    ).trim();

    return {
      summary: summaryText,
      originalTokenCount: serialized.length,
      finalTokenCount: summaryText.length,
      preservedSources: preserveSourceAttribution ? sources : undefined,
    };
  }

  public async checkHealth(): Promise<{ isHealthy: boolean; details?: any; dependencies?: Array<{name: string; isHealthy: boolean; details?: any}> }> {
    if (!this.isInitialized) {
      return { isHealthy: false, details: { message: `LLMUtilityAI (ID: ${this.utilityId}) not initialized.` } };
    }
    // Check if AIModelProviderManager is available and can provide a default provider
    const providerHealth = typeof (this.llmProviderManager as any)?.checkHealth === 'function'
      ? await (this.llmProviderManager as any).checkHealth()
      : undefined;
    const providerManagerHealthy =
      providerHealth?.isOverallHealthy ??
      (this.llmProviderManager as any)?.isInitialized ??
      !!this.llmProviderManager;
    const providerManagerDetails = providerHealth || (providerManagerHealthy ? { status: 'initialized' } : { message: 'AIModelProviderManager not initialized.' });

    return {
      isHealthy: providerManagerHealthy,
      details: { utilityId: this.utilityId, status: 'Initialized', defaultModelId: this.config.defaultModelId },
      dependencies: [{ name: 'AIModelProviderManager', isHealthy: providerManagerHealthy, details: providerManagerDetails }]
    };
  }

  // Training methods are not applicable for this LLM-proxy utility AI
  public async trainModel(): Promise<{success: boolean; message?: string; modelId?: string}> {
    return { success: false, message: "Training not supported by LLMUtilityAI." };
  }
  public async saveTrainedModel(): Promise<{success: boolean; pathOrStoreId?: string; message?: string}> {
    return { success: false, message: "Model saving not supported by LLMUtilityAI." };
  }
  public async loadTrainedModel(): Promise<{success: boolean; message?: string}> {
    return { success: false, message: "Model loading not supported by LLMUtilityAI." };
  }

   public async shutdown(): Promise<void> {
    this.isInitialized = false;
    console.log(`LLMUtilityAI (ID: ${this.utilityId}) shut down.`);
    // Does not own llmProviderManager, so doesn't shut it down.
  }
}

