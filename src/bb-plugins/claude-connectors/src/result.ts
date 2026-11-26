import { z } from 'zod';

export type ToolContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export type FormattedToolResult = string | { content: ToolContentPart[]; isError: boolean };

const contentReplySchema = z.object({
  content: z.array(z.object({
    type: z.string(),
    text: z.string().optional(),
    data: z.string().optional(),
    mimeType: z.string().optional(),
  }).passthrough()),
  isError: z.boolean().optional(),
});

export function bounded(value: unknown, maxChars: number): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… truncated at ${maxChars} characters.` : text;
}

/**
 * Formats an MCP tools/call result for BB agent tools.
 * Preserves image content parts (for browser screenshots) and bounds text output.
 */
export function formatToolResult(result: unknown, maxTextChars: number): FormattedToolResult {
  const parsed = contentReplySchema.safeParse(result);
  if (!parsed.success) return bounded(result, maxTextChars);

  const parts: ToolContentPart[] = [];
  let textBuffer: string[] = [];
  let remaining = maxTextChars;
  let truncated = false;

  const flushText = () => {
    if (textBuffer.length === 0) return;
    const combined = textBuffer.join('\n');
    textBuffer = [];
    if (truncated) return;
    if (combined.length <= remaining) {
      remaining -= combined.length;
      parts.push({ type: 'text', text: combined });
    } else {
      parts.push({ type: 'text', text: `${combined.slice(0, remaining)}\n… truncated at ${maxTextChars} characters.` });
      remaining = 0;
      truncated = true;
    }
  };

  for (const part of parsed.data.content) {
    if (part.type === 'image' && typeof part.data === 'string' && part.data.length > 0 && typeof part.mimeType === 'string' && part.mimeType.length > 0) {
      flushText();
      parts.push({ type: 'image', data: part.data, mimeType: part.mimeType });
      continue;
    }
    textBuffer.push(part.text ?? JSON.stringify(part));
  }
  flushText();

  if (parts.length === 0) parts.push({ type: 'text', text: '' });
  return { content: parts, isError: parsed.data.isError === true };
}
