import { z } from 'zod';
import { bucketInfo, toolBucket, type BucketId } from './taxonomy';

export const wireSlots = ['system', 'tools', 'messages'] as const;
export type WireSlot = typeof wireSlots[number];
export const sectionKinds = ['text', 'input', 'output', 'error'] as const;
export interface WireSection {
  kind: typeof sectionKinds[number];
  text: string;
  /** The part this text belongs to when it is shown here only as the other half of a tool call. */
  from?: number;
}
/** One piece of a request, in the order the provider reads it. */
export interface WirePart {
  index: number;
  slot: WireSlot;
  path: string;
  bucket: BucketId;
  /** Names the part without quoting it, except for file paths and tool names. Numbers match `path`. */
  title: string;
  /** The start of the text. Only the Raw reader may show it. */
  excerpt: string | null;
  /** Null when the size cannot be read from the request, as for images and encrypted reasoning. */
  tokens: number | null;
  /** Estimated tokens before this part. */
  offset: number;
  chars: number;
  side: 'input' | 'output' | null;
  sections: WireSection[];
}
export interface WireRequest { instructions?: string; tools?: unknown[]; input: unknown[] }

const proseBytes = 4;
const codeBytes = 3.5;
/** Code and JSON carry more symbols per word than prose, and so fewer bytes per token. */
export function bytesPerToken(text: string): number {
  const sample = text.slice(0, 4096);
  if (!sample) return proseBytes;
  const symbols = sample.match(/[{}[\]()<>=;:"'`\\/|&$#*+_]/g)?.length ?? 0;
  return symbols / sample.length > 0.08 ? codeBytes : proseBytes;
}
// Runs on the execution host and in the browser preview, so it cannot use Node's Buffer.
const encoder = new TextEncoder();
const byteLength = (text: string | null | undefined) => text ? encoder.encode(text).length : 0;
const estimate = (text: string, divisor = bytesPerToken(text), extraBytes = 0) => Math.ceil((byteLength(text) + extraBytes) / divisor);

const itemSchema = z.object({ type: z.string().default('message') }).loose();
const textBlock = z.object({ type: z.string(), text: z.string().optional() }).loose();
const messageSchema = z.object({ role: z.string(), content: z.union([z.string().transform(text => [{ type: 'input_text', text }]), z.array(textBlock)]) });
const callSchema = z.object({ name: z.string(), namespace: z.string().nullish(), arguments: z.string().optional(), input: z.string().optional(), call_id: z.string().nullish() });
const shellSchema = z.object({ action: z.unknown(), call_id: z.string().nullish() });
const outputSchema = z.object({ output: z.union([z.string(), z.array(textBlock).transform(blocks => blocks.map(value => value.text ?? '').join('\n'))]),
  call_id: z.string().nullish(), name: z.string().nullish(), namespace: z.string().nullish() });
const reasoningSchema = z.object({ summary: z.array(textBlock).catch([]), content: z.array(textBlock).nullish().catch(null) });

type Draft = Omit<WirePart, 'index' | 'offset'> & { callId?: string };
const titleLimit = 160;
const firstLine = (text: string) => text.trimStart().split('\n', 1)[0].replace(/\s+/g, ' ').slice(0, 90);

/** Tool runners put the exit code above an `Output:` line, or in a metadata object. Output that only mentions one is not a failure. */
function failed(output: string): boolean {
  const header = /^[\s\S]{0,400}?^Output:/m.exec(output)?.[0];
  const code = header ? /^(?:Exit code: |Process exited with code )(-?\d+)/m.exec(header) : output.startsWith('{') ? /"exit_code":\s*(-?\d+)/.exec(output.slice(-400)) : null;
  return code !== null && Number(code[1]) !== 0;
}

const instructionHeading = /^# AGENTS\.md instructions(?: for (.+))?/;
const projectMarker = '--- project-doc ---';
function textParts(role: string, text: string, path: string, index: number): Draft[] {
  const part = (bucket: BucketId, title: string, content: string, excerpt: string | null = null): Draft => ({ slot: 'messages', path, bucket, title: title.slice(0, titleLimit), excerpt, tokens: estimate(content), chars: content.length, side: null, sections: [{ kind: 'text', text: content }] });
  const heading = instructionHeading.exec(text);
  if (heading) {
    const file = heading[1] ? `${heading[1].trim().replace(/\/$/, '')}/AGENTS.md` : 'Project AGENTS.md';
    const split = text.indexOf(projectMarker);
    return split < 0 ? [part('agents_local', file, text)] : [part('agents_global', 'Global AGENTS.md', text.slice(0, split)), part('agents_local', file, text.slice(split))];
  }
  if (/^\s*(?:<skills_instructions>|## Skills\b)/.test(text)) return [part('skills', 'Available skills', text)];
  const system = role === 'developer' || role === 'system';
  return [part(system ? 'baseline' : 'chat', `${role.charAt(0).toUpperCase()}${role.slice(1)} message ${index}`, text, firstLine(text) || null)];
}

function itemParts(raw: unknown, index: number, callNames: Map<string, string>): Draft[] {
  const path = `input[${index}]`;
  const unknown = (bucket: BucketId, title: string): Draft => ({ slot: 'messages', path, bucket, title, excerpt: null, tokens: null, chars: 0, side: null, sections: [] });
  const item = itemSchema.safeParse(raw).data;
  if (!item) return [unknown('other', 'Unrecognised item')];
  switch (item.type) {
    case 'message': {
      const message = messageSchema.safeParse(item).data;
      if (!message) break;
      return message.content.flatMap((content, position): Draft[] => {
        const at = `${path}.content[${position}]`;
        if (typeof content.text === 'string') return textParts(message.role, content.text, at, index);
        return [{ ...unknown(/image/.test(content.type) ? 'media' : 'other', /image/.test(content.type) ? 'Image' : content.type.slice(0, titleLimit)), path: at }];
      });
    }
    case 'function_call':
    case 'custom_tool_call': {
      const call = callSchema.safeParse(item).data;
      const body = call?.arguments ?? call?.input;
      if (!call || body === undefined) break;
      return [{ slot: 'messages', path, bucket: toolBucket(call.name), title: `${call.name.slice(0, titleLimit)} call ${index}`, excerpt: firstLine(body) || null, side: 'input', chars: body.length,
        tokens: estimate(body, codeBytes, byteLength(call.name) + byteLength(call.namespace ?? 'functions')), sections: [{ kind: 'input', text: body }], ...call.call_id ? { callId: call.call_id } : {} }];
    }
    case 'local_shell_call': {
      const call = shellSchema.safeParse(item).data;
      if (!call) break;
      const body = JSON.stringify(call.action ?? {}, null, 2);
      return [{ slot: 'messages', path, bucket: 'shell', title: `local_shell call ${index}`, excerpt: null, side: 'input', chars: body.length, tokens: estimate(body, codeBytes), sections: [{ kind: 'input', text: body }], ...call.call_id ? { callId: call.call_id } : {} }];
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
    case 'local_shell_call_output': {
      const result = outputSchema.safeParse(item).data;
      if (!result) break;
      const name = (result.call_id ? callNames.get(result.call_id) : undefined) ?? result.name ?? null;
      return [{ slot: 'messages', path, bucket: name ? toolBucket(name) : 'codemode', title: `${name ? name.slice(0, titleLimit) : 'Tool'} result ${index}`, excerpt: null, side: 'output', chars: result.output.length,
        tokens: estimate(result.output, undefined, byteLength(result.call_id) + byteLength(result.name) + byteLength(result.namespace)),
        sections: [{ kind: failed(result.output) ? 'error' : 'output', text: result.output }], ...result.call_id ? { callId: result.call_id } : {} }];
    }
    case 'reasoning': {
      const reasoning = reasoningSchema.safeParse(item).data;
      const text = [...reasoning?.summary ?? [], ...reasoning?.content ?? []].map(value => value.text ?? '').filter(Boolean).join('\n\n');
      return text ? [{ ...unknown('reasoning', `Reasoning summary ${index}`), excerpt: firstLine(text), tokens: estimate(text), chars: text.length, sections: [{ kind: 'text', text }] }] : [unknown('reasoning', 'Encrypted reasoning')];
    }
    case 'compaction':
    case 'compaction_summary': return [unknown('compaction', 'Encrypted compaction summary')];
  }
  return [unknown('other', item.type.slice(0, titleLimit))];
}

function toolPart(tool: unknown, index: number): Draft {
  const named = z.object({ name: z.string().optional(), type: z.string().optional() }).safeParse(tool).data;
  const title = (named?.name ?? named?.type ?? `Definition ${index}`).slice(0, titleLimit);
  const compact = JSON.stringify(tool) ?? '';
  return { slot: 'tools', path: `tools[${index}]`, bucket: title.startsWith('mcp__') ? 'mcp' : 'cm_catalog', title, excerpt: null, side: null,
    tokens: named ? estimate(compact, codeBytes) : null, chars: compact.length, sections: named ? [{ kind: 'text', text: JSON.stringify(tool, null, 2) }] : [] };
}

/** Splits a Codex request into parts in wire order: instructions, tool definitions, then input. */
export function wireParts({ instructions, tools = [], input }: WireRequest): WirePart[] {
  const callNames = new Map<string, string>();
  for (const raw of input) {
    const item = itemSchema.safeParse(raw).data;
    if (item?.type === 'local_shell_call' && typeof item.call_id === 'string') callNames.set(item.call_id, 'local_shell');
    else if (typeof item?.name === 'string' && typeof item.call_id === 'string' && item.type.endsWith('call')) callNames.set(item.call_id, item.name);
  }
  const drafts: Draft[] = [
    ...instructions ? [{ slot: 'system', path: 'instructions', bucket: 'baseline', title: 'Request instructions', excerpt: null, tokens: estimate(instructions), chars: instructions.length, side: null, sections: [{ kind: 'text', text: instructions }] } satisfies Draft] : [],
    ...tools.map(toolPart),
    ...input.flatMap((raw, index) => itemParts(raw, index, callNames)),
  ];
  let offset = 0;
  const parts = drafts.map((draft, index): WirePart => {
    const part: WirePart = { slot: draft.slot, path: draft.path, bucket: draft.bucket, title: draft.title, excerpt: draft.excerpt, tokens: draft.tokens, chars: draft.chars, side: draft.side, sections: draft.sections, index, offset };
    offset += draft.tokens ?? 0;
    return part;
  });
  const calls = new Map<string, number>();
  for (const [index, { callId, side }] of drafts.entries()) {
    if (!callId) continue;
    if (side === 'input') { calls.set(callId, index); continue; }
    const call = calls.get(callId);
    if (call === undefined) continue;
    calls.delete(callId);
    const [asked] = parts[call].sections;
    const [answered] = parts[index].sections;
    parts[call].sections.push({ ...answered, from: index });
    parts[index].sections.unshift({ ...asked, from: call });
  }
  return parts;
}

export interface WireCategory { id: BucketId; bucket: BucketId; label: string; kind: 'used'; tokens: number; inputTokens: number; outputTokens: number; entries: { id: string; label: string; tokens: number; rawIndex: number }[] }
/** Totals per bucket with its largest entries. `uncounted` parts have no readable size, and `omitted` entries are counted but not listed. */
export function wireCategories(parts: readonly WirePart[], entryLimit = 500): { categories: WireCategory[]; total: number; uncounted: number; omitted: number } {
  const categories = new Map<BucketId, WireCategory>();
  let [total, uncounted] = [0, 0];
  for (const { index, path, bucket, title, tokens, side } of parts) {
    if (tokens === null) { uncounted++; continue; }
    const category = categories.get(bucket) ?? { id: bucket, bucket, label: bucketInfo[bucket].label, kind: 'used', tokens: 0, inputTokens: 0, outputTokens: 0, entries: [] };
    categories.set(bucket, category);
    total += tokens;
    category.tokens += tokens;
    if (side) category[side === 'input' ? 'inputTokens' : 'outputTokens'] += tokens;
    category.entries.push({ id: path, label: title, tokens, rawIndex: index });
  }
  let omitted = 0;
  for (const category of categories.values()) {
    omitted += Math.max(0, category.entries.length - entryLimit);
    category.entries = category.entries.sort((a, b) => b.tokens - a.tokens).slice(0, entryLimit);
  }
  return { categories: [...categories.values()], total, uncounted, omitted };
}
/** A part without its text, for the list the reader opens with. */
export const indexPart = ({ sections, ...part }: WirePart) => ({ ...part, failed: sections.some(section => section.kind === 'error') });
export const boundedSections = (part: WirePart, limit: number) => part.sections.map(({ text, ...section }) => ({ ...section, text: text.slice(0, limit), chars: text.length }));
