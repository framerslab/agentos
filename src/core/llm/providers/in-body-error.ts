/**
 * @module core/llm/providers/in-body-error
 *
 * The failure an API reports inside an answer it has accepted with a 200: on the body, on one event of its stream, or
 * on the choice the failure ended. Read as an answer, it is an empty one, or half of one, that finished.
 */

/** A failure an answer reports in its body, after the server accepted the request with a 200. */
export interface InBodyError {
  message: string;
  /** The status it names as a number, else the provider's own word for it. */
  code?: string | number;
  /** The provider's class for it, such as `server_error`. */
  type?: string;
  /** The HTTP status it stands for, when it names one that can be told of this key. */
  status?: number;
  /** The field it was read from, as it came. */
  raw: unknown;
}

/**
 * The HTTP status behind the error words that mean the request may succeed later or elsewhere. They are the codes and
 * types of OpenAI's API (https://developers.openai.com/api/docs/guides/error-codes) and the types of Anthropic's
 * (https://platform.claude.com/docs/en/api/errors), which gateways pass on.
 */
const STATUS_OF_ERROR_WORD = new Map<string, number>([
  ['server_error', 500],
  ['api_error', 500],
  ['rate_limit_exceeded', 429],
  ['rate_limit_error', 429],
  ['server_is_overloaded', 503],
  ['service_unavailable_error', 503],
  ['overloaded_error', 529],
  ['vector_store_timeout', 504],
  ['timeout_error', 504],
]);

/** The HTTP status an error's code or type stands for, when it means the request may succeed later or elsewhere. */
export function statusOfErrorWord(word: unknown): number | undefined {
  return typeof word === 'string' ? STATUS_OF_ERROR_WORD.get(word) : undefined;
}

/** The fields read here of a Chat Completions body, or of one event of its stream. */
interface ChatAnswer {
  error?: unknown;
  /** MiniMax's report on its own API; a `status_code` of 0 is a success. */
  base_resp?: { status_code?: unknown; status_msg?: unknown } | null;
  choices?: ReadonlyArray<{
    error?: unknown;
    finish_reason?: unknown;
    message?: { content?: unknown; refusal?: unknown; tool_calls?: readonly unknown[] | null } | null;
  } | null> | null;
}

const word = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** Reads an `error` field; one that is absent, or says nothing (`{}`, or every field of it empty), reports nothing. */
function readError(raw: unknown): InBodyError | undefined {
  if (!raw) return undefined;
  const fields = (typeof raw === 'object' ? raw : { message: String(raw) }) as Record<string, unknown>;
  if (!Object.values(fields).some((value) => value !== null && value !== undefined && value !== '')) return undefined;
  const named = [fields.code, fields.status_code]
    .map((value) => (typeof value === 'number' || word(value) !== undefined ? Number(value) : NaN))
    .find((value) => Number.isInteger(value) && value >= 400 && value <= 599);
  const said = word(fields.message);
  const type = word(fields.type);
  // A code of the vendor's own is kept as it came; an error that says something in fields not read here is still one.
  const code = named ?? word(fields.code) ?? (typeof fields.code === 'number' ? fields.code : undefined) ?? type;
  const behindTheEndpoint = named === 401 || named === 403;
  const message = said ?? 'The provider reported an error in its answer';
  return {
    message: behindTheEndpoint ? `In-body error ${named}: ${message}` : message,
    ...(code !== undefined ? { code } : {}),
    ...(type !== undefined ? { type } : {}),
    status: named === undefined ? statusOfErrorWord(fields.code) ?? statusOfErrorWord(type) : behindTheEndpoint ? undefined : named,
    raw,
  };
}

/**
 * The failure a Chat Completions answer, or one event of its stream, reports; else undefined. It is read from the
 * `error` field of the body, or, on a first choice that `finish_reason: 'error'` ended, of that choice. The field is an
 * object with a message, a type and a code, as OpenAI and the gateways that speak its API send it, or the message
 * alone. The code is a word (`server_error`), or a status as a number or as digits (LiteLLM's `"429"`).
 *
 * A 401 or 403 in here was answered to an attempt behind the endpoint that accepted this key. The message says it, so
 * the next provider is tried, and it is not given as the status, which would be held against this key.
 *
 * MiniMax reports a failure of its own API in `base_resp`, with a code of its own. It stands for an unusable answer
 * from upstream (502).
 */
export function inBodyErrorOf(body: unknown): InBodyError | undefined {
  const answer = (body ?? {}) as ChatAnswer;
  const choice = answer.choices?.[0];
  const reported = readError(answer.error) ?? (choice?.finish_reason === 'error' ? readError(choice.error) : undefined);
  if (reported) return reported;
  const own = answer.base_resp;
  // 0, as a number or as digits, is a success.
  if (!own?.status_code || Number(own.status_code) === 0) return undefined;
  const code = String(own.status_code);
  return { message: `MiniMax error ${code}: ${word(own.status_msg) ?? 'no message'}`, code, status: 502, raw: own };
}

/**
 * The failure a whole Chat Completions answer reports in place of one; else undefined. A first choice that holds an
 * answer (text, a tool call or a refusal) and was not ended by an error is the answer, whatever else the body reports.
 */
export function failedAnswerOf(body: unknown): InBodyError | undefined {
  const choice = (body as ChatAnswer | null | undefined)?.choices?.[0];
  const message = choice?.message;
  // A refusal is an answer, an empty one included.
  const answered = choice?.finish_reason !== 'error' && (Boolean(message?.content || message?.tool_calls?.length) || typeof message?.refusal === 'string');
  return answered ? undefined : inBodyErrorOf(body);
}
