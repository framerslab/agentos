import type { ChatMessage, MessageContentPart } from './IProvider';

/** Convert a chat image into an Anthropic block without changing native blocks. */
export function anthropicContentPart(part: MessageContentPart): MessageContentPart {
  if (part.type !== 'image_url' || !('image_url' in part)) return part;
  const url: string = part.image_url.url;
  const data = /^data:([^;]+);base64,(.*)$/.exec(url);
  return {
    type: 'image',
    source: data
      ? { type: 'base64', media_type: data[1], data: data[2] }
      : { type: 'url', url },
    ...(part.cache_control ? { cache_control: part.cache_control } : {}),
  };
}

/**
 * A history breakpoint belongs on the tool result itself. Unwrap a
 * single text block even when a hook has removed the marker, and keep
 * images and mixed results as content blocks. Leave the transcript intact.
 */
export function anthropicToolResult(message: ChatMessage): MessageContentPart {
  let marker: unknown;
  const parts = Array.isArray(message.content) ? message.content.map((part) => {
    if (!('cache_control' in part)) return anthropicContentPart(part);
    const { cache_control, ...rest } = part;
    marker = cache_control ?? marker;
    return anthropicContentPart(rest);
  }) : undefined;
  const single = parts?.length === 1 ? parts[0] : undefined;
  return {
    type: 'tool_result',
    tool_use_id: message.tool_call_id ?? 'unknown',
    content: single?.type === 'text' && 'text' in single ? single.text : parts ?? message.content ?? '',
    ...(marker ? { cache_control: marker } : {}),
  };
}
