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

/**
 * Formats a tool call result for BB. After `bb.ui.requestInput` detaches a tool call, BB only
 * resumes an idle thread on non-error results, so MCP `isError: true` replies are unwrapped into
 * a non-error JSON error payload.
 */
export function deliverToolResult(
  result: unknown,
  opts: { askedUser: boolean; connector: string; tool: string; maxChars: number },
): FormattedToolResult {
  const formatted = formatToolResult(result, opts.maxChars);
  if (!opts.askedUser || typeof formatted === 'string' || !formatted.isError) return formatted;
  const text = formatted.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map(part => part.text)
    .join('\n')
    .trim();
  return bounded({
    status: 'error',
    connector: opts.connector,
    tool: opts.tool,
    error: text || `${opts.connector}/${opts.tool} failed.`,
  }, opts.maxChars);
}

export type ConnectorToolListEntry = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
};

export type ConnectorToolListPayload = {
  profile: string;
  connector: string;
  mode: string;
  readOnlyThread: boolean;
  tools: ConnectorToolListEntry[];
  note: string;
};

/**
 * Formats claude_connectors_list tool payloads as valid JSON within maxChars.
 * Falls back from pretty JSON -> compact JSON -> schema-omitted JSON -> truncated tool slice
 * so downstream JSON parsers never break on mid-JSON truncation.
 */
export function formatConnectorToolList(payload: ConnectorToolListPayload, maxChars: number): string {
  const pretty = JSON.stringify(payload, null, 1);
  if (pretty.length <= maxChars) return pretty;

  const compact = JSON.stringify(payload);
  if (compact.length <= maxChars) return compact;

  const withoutSchemas = {
    ...payload,
    schemasOmitted: true,
    next: 'Input schemas were omitted to fit the output limit. Call claude_connectors_list with both `connector` and `tool` to inspect one tool\'s inputSchema.',
    tools: payload.tools.map(({ inputSchema: _schema, ...rest }) => rest),
  };
  const compactWithoutSchemas = JSON.stringify(withoutSchemas);
  if (compactWithoutSchemas.length <= maxChars) return compactWithoutSchemas;

  const kept: Omit<ConnectorToolListEntry, 'inputSchema'>[] = [];
  for (const entry of withoutSchemas.tools) {
    const candidate = JSON.stringify({
      ...withoutSchemas,
      truncated: true,
      totalTools: withoutSchemas.tools.length,
      returnedTools: kept.length + 1,
      tools: [...kept, entry],
    });
    if (candidate.length > maxChars) break;
    kept.push(entry);
  }
  return JSON.stringify({
    ...withoutSchemas,
    truncated: true,
    totalTools: withoutSchemas.tools.length,
    returnedTools: kept.length,
    tools: kept,
  });
}
