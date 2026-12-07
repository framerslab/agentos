/**
 * @file cliRequestText.ts
 * The text the command-line providers (`gemini-cli`, `claude-code-cli`) send a model. Neither CLI takes chat messages
 * or tool schemas: each provider sends a system prompt, with its tool prompt appended where the request offers tools,
 * and the conversation as one string of tagged messages. The providers write that text with these functions, and the
 * GMI counts what the text adds beside the chat messages ({@link cliToolPromptOf}, {@link cliConversationOverheadTokensOf}),
 * so a prompt sized for the model's context still fits once the provider has written it.
 */
import type { ChatMessage } from './IProvider';

/** The providers that send a request as text to a command-line model. */
export type CliTextProviderId = 'gemini-cli' | 'claude-code-cli';

const CLI_TEXT_PROVIDERS: ReadonlySet<string> = new Set<CliTextProviderId>(['gemini-cli', 'claude-code-cli']);

/**
 * Whether a provider sends its requests as CLI text.
 *
 * @param providerId - The provider's id.
 * @returns True for `gemini-cli` and `claude-code-cli`.
 */
export function isCliTextProvider(providerId: string | undefined): providerId is CliTextProviderId {
  return typeof providerId === 'string' && CLI_TEXT_PROVIDERS.has(providerId);
}

/**
 * A message's text as the CLI providers send it: a string as it is, the text parts of a parts array joined with
 * nothing between (image parts are not sent), and anything else as its string.
 *
 * @param content - The message's content.
 * @returns The text; '' for no content.
 */
export function cliContentText(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part: { type?: unknown }) => part?.type === 'text')
      .map((part: { text?: unknown }) => (typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return String(content);
}

/**
 * Text as it stands between the conversation's tags: `&`, `<` and `>` written as `&amp;`, `&lt;` and `&gt;`, so a
 * message's text (recalled memory, a tool's output, what a person wrote) can never read as the conversation's own
 * markup, a literal `</message>` included.
 *
 * @param text - The text.
 * @returns The escaped text.
 */
export function escapeCliText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Text as it stands in an attribute of the conversation's tags or the tool prompt's: escaped as {@link escapeCliText},
 * and `"` written as `&quot;`.
 *
 * @param text - The text.
 * @returns The escaped text.
 */
export function escapeCliAttribute(text: string): string {
  return escapeCliText(text).replace(/"/g, '&quot;');
}

/** One user message within a tagged CLI conversation. */
export function cliUserMessageTextOf(content: string): string {
  return `<message role="user">${escapeCliText(content)}</message>`;
}

/** The text of a message within a tagged CLI conversation. */
export function cliTaggedMessageTextOf(
  msg: { role: string; content: unknown; tool_call_id?: string; tool_calls?: ChatMessage['tool_calls'] },
): string {
  const text = cliContentText(msg.content);
  if (msg.role === 'user') return cliUserMessageTextOf(text);
  if (msg.role === 'tool') {
    return `<message role="tool" tool_call_id="${escapeCliAttribute(msg.tool_call_id ?? '')}">${escapeCliText(text)}</message>`;
  }
  if (msg.role === 'assistant' && msg.tool_calls?.length) {
    const toolCallXml = msg.tool_calls
      .map((tc) => `<tool_call name="${escapeCliAttribute(String(tc.function.name))}">${escapeCliText(String(tc.function.arguments))}</tool_call>`)
      .join('');
    return `<message role="assistant">${toolCallXml}</message>`;
  }
  return `<message role="${escapeCliAttribute(msg.role)}">${escapeCliText(text)}</message>`;
}

/** A tool call as a chat message or a prompt's history message carries it. */
interface CliToolCallLike {
  name?: unknown;
  arguments?: unknown;
  function?: { name?: unknown; arguments?: unknown };
}

function toolCallNameOf(call: CliToolCallLike): string {
  const name = call.function?.name ?? call.name;
  return typeof name === 'string' ? name : '';
}

/**
 * The conversation as the CLI providers send it. A conversation of one user message is that message's text alone, as
 * written. Any other is a `<conversation>` element with one `<message>` element a message, one a line: a tool result
 * carries its `tool_call_id`, and an assistant message with tool calls carries one `<tool_call>` element a call, its
 * body the call's arguments. Every message's text and every call's arguments are escaped ({@link escapeCliText}), and
 * every attribute value ({@link escapeCliAttribute}), so the only tags in the text are the conversation's own.
 *
 * @param messages - The request's messages other than its system messages.
 * @returns The conversation text; '' for no messages.
 */
export function cliConversationTextOf(messages: readonly ChatMessage[]): string {
  if (messages.length === 0) return '';
  if (messages.length === 1 && messages[0].role === 'user') return cliContentText(messages[0].content);

  return ['<conversation>', ...messages.map(cliTaggedMessageTextOf), '</conversation>'].join('\n');
}

/**
 * What {@link cliConversationTextOf} adds to a conversation's messages, for a count of it: the `<conversation>`
 * element's tags, each message's tags with its `role` and `tool_call_id`, each tool call's tags with its name, the line
 * break between two lines, and the extra tokens from escaping the message text and tool arguments.
 *
 * @param messages - The prompt's history messages; system and summary messages go to the system prompt and carry no
 *   tags.
 * @param extraUserMessages - How many more user messages the request carries beside the history (the turn's memory
 *   message, its own user message, a note sent as a message of its own).
 * @param count - The host prompt engine's estimator for the target model.
 * @returns The overhead in tokens.
 */
export async function cliConversationOverheadTokensOf(
  messages: ReadonlyArray<{ role?: unknown; content?: unknown; tool_call_id?: unknown; tool_calls?: readonly CliToolCallLike[] | null }>,
  extraUserMessages: number,
  count: (text: string) => Promise<number>,
): Promise<number> {
  const parts: string[] = ['<conversation>\n'];
  const escapedBodies: Array<{ original: string; escaped: string }> = [];
  const recordBody = (original: string): void => {
    const escaped = escapeCliText(original);
    if (escaped !== original) escapedBodies.push({ original, escaped });
  };
  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'summary') continue;
    if (msg.role === 'tool') {
      recordBody(cliContentText(msg.content));
      parts.push(`<message role="tool" tool_call_id="${escapeCliAttribute(typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '')}"></message>\n`);
    } else if (msg.role === 'assistant' && msg.tool_calls?.length) {
      const calls = msg.tool_calls.map((tc) => {
        const args = tc.function?.arguments ?? tc.arguments;
        recordBody(typeof args === 'string' ? args : JSON.stringify(args ?? {}));
        return `<tool_call name="${escapeCliAttribute(toolCallNameOf(tc))}"></tool_call>`;
      });
      parts.push(`<message role="assistant">${calls.join('')}</message>\n`);
    } else {
      recordBody(cliContentText(msg.content));
      parts.push(`<message role="${escapeCliAttribute(typeof msg.role === 'string' ? msg.role : 'user')}"></message>\n`);
    }
  }
  for (let i = 0; i < extraUserMessages; i += 1) parts.push(`${cliUserMessageTextOf('')}\n`);
  parts.push('</conversation>');
  let overhead = await count(parts.join(''));
  for (const { original, escaped } of escapedBodies) {
    overhead += Math.max(0, (await count(escaped)) - (await count(original)));
  }
  return overhead;
}

/**
 * The instruction a CLI provider gives for the request's tool choice.
 *
 * @param toolChoice - The request's `toolChoice`.
 * @returns The instruction.
 */
export function cliToolChoiceInstruction(toolChoice: unknown): string {
  if (!toolChoice || toolChoice === 'auto') {
    return 'Use tools if helpful to answer the user, otherwise respond with text.';
  }
  if (toolChoice === 'required') {
    return 'You MUST call at least one tool. Do not respond with text only.';
  }
  if (toolChoice === 'none') {
    return 'Do not use any tools. Respond with text only.';
  }
  const named = (toolChoice as { function?: { name?: unknown } } | null)?.function?.name;
  if (typeof toolChoice === 'object' && named) {
    return `You MUST call the tool named "${String(named)}".`;
  }
  return 'Use tools if helpful to answer the user, otherwise respond with text.';
}

/**
 * What a CLI provider appends to the system prompt for a request that offers tools: the tools as `<tool>` elements,
 * the tool-choice instruction, and how to answer with a tool call. The provider sends it in place of tool schemas.
 *
 * @param providerId - The CLI provider.
 * @param tools - The request's tools; `{ function: { name, description, parameters } }` or the function itself.
 * @param toolChoice - The request's `toolChoice`.
 * @returns The text, starting with the blank line that joins it to the system prompt; '' where the provider sends no
 *   tools (none offered, or `toolChoice` is `'none'`).
 */
export function cliToolPromptOf(providerId: CliTextProviderId, tools: readonly unknown[] | undefined, toolChoice?: unknown): string {
  if (!tools || tools.length === 0 || toolChoice === 'none') return '';
  const toolsXml = tools.map((t) => {
    const tool = t as { function?: Record<string, unknown> } & Record<string, unknown>;
    const fn = (tool.function ?? tool) as { name?: unknown; description?: unknown; parameters?: unknown };
    const description = typeof fn.description === 'string' ? fn.description : fn.description == null ? '' : String(fn.description);
    return `<tool name="${escapeCliAttribute(String(fn.name))}" description="${escapeCliAttribute(description)}">\n  <parameters>${escapeCliText(JSON.stringify(fn.parameters ?? {}))}</parameters>\n</tool>`;
  }).join('\n');
  const choiceInstruction = cliToolChoiceInstruction(toolChoice);

  if (providerId === 'claude-code-cli') {
    return `

<available_tools>
${toolsXml}
</available_tools>

<instructions>
${choiceInstruction}
When calling tools, respond with response_type "tool_calls" and include an array of tool calls.
When responding with text, respond with response_type "text" and include your response in the "text" field.
Each tool call must include "id" (unique string), "name" (tool name), and "arguments" (object matching the tool's parameters schema).
</instructions>`;
  }
  return `

<available_tools>
${toolsXml}
</available_tools>

<response_format>
${choiceInstruction}
When you want to call a tool, respond with XML:
<tool_call id="unique-id" name="tool_name">{"arg": "value"}</tool_call>
When responding with text, respond normally without XML tags.
You may include multiple tool_call blocks in one response.
Each tool_call must include id (unique string), name (tool name), and a JSON body matching the tool's parameters schema.
</response_format>`;
}

/**
 * A request's messages as a CLI provider sends them: the system messages' text, one a line and trimmed, and the
 * conversation of the others ({@link cliConversationTextOf}).
 *
 * @param messages - The request's messages.
 * @returns The system prompt (before any tool prompt) and the conversation.
 */
export function cliMessagesTextOf(messages: readonly ChatMessage[]): { systemPrompt: string; conversationPrompt: string } {
  let systemPrompt = '';
  const nonSystemMessages: ChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      systemPrompt += cliContentText(msg.content) + '\n';
    } else {
      nonSystemMessages.push(msg);
    }
  }
  return { systemPrompt: systemPrompt.trim(), conversationPrompt: cliConversationTextOf(nonSystemMessages) };
}
