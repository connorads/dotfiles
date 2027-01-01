import { isAgentOnly, isRecord, visibleText, type TextMention } from './prompt-input.ts';

export type InputItem = { type: string; text?: string; [key: string]: unknown };

// A user prompt that bb can rewind to. `seq` is the event sequence of its
// `client/turn/requested` event, which editMessage and fork take as their anchor.
export interface Prompt {
  seq: number;
  text: string;
  // Ranges into `text`.
  mentions: readonly TextMention[];
  input: readonly InputItem[];
  createdAt: number | null;
}

export interface EventRow {
  seq: number | string;
  type: string;
  data: unknown;
  createdAt?: number;
}

const isInputItem = (value: unknown): value is InputItem =>
  isRecord(value) && typeof value.type === 'string' && (value.text === undefined || typeof value.text === 'string');

export function promptsFromEvents(rows: readonly EventRow[]): Prompt[] {
  return rows.flatMap(row => {
    if (row.type !== 'client/turn/requested' || !isRecord(row.data) || row.data.initiator !== 'user') return [];
    const input = Array.isArray(row.data.input) ? row.data.input.filter(isInputItem) : [];
    return [{ seq: Number(row.seq), ...visibleText(input), input, createdAt: row.createdAt ?? null }];
  }).sort((a, b) => a.seq - b.seq);
}

// Text and mentions left as they were keep their original blocks. Otherwise the text becomes one
// block with the mentions that remain. Attachments stay either way. Agent-only blocks never go
// back, because BB adds its instructions and resolves plugin mentions again on every edit.
export function editedInput(prompt: Prompt, text: string, mentions: readonly TextMention[]): InputItem[] {
  const visible = prompt.input.filter(item => !isAgentOnly(item));
  if (text === prompt.text && JSON.stringify(mentions) === JSON.stringify(prompt.mentions)) return visible;
  return [{ type: 'text', text, mentions }, ...visible.filter(item => item.type !== 'text')];
}
