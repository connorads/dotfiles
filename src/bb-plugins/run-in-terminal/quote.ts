import type { useComposers } from '@get-bb/plugin-sdk/app';

type Draft = Pick<ReturnType<typeof useComposers>[number], 'scope' | 'insert'>;

export function quoteText(selection: string, mode: 'formatted' | 'bare'): string {
  if (!selection.trim()) return '';
  if (mode === 'bare') return selection;
  const text = selection.replace(/\r\n?/g, '\n');
  let width = 3;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  return fence + 'text\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
}

export async function deliverQuote(
  threadId: string | null, text: string, drafts: readonly Draft[], copy: (text: string) => Promise<boolean>,
): Promise<'draft' | 'clipboard' | 'failed'> {
  const draft = drafts.find(({ scope }) => scope.kind === 'thread' && scope.threadId === threadId);
  if (draft) {
    try {
      draft.insert(text, { at: 'end', block: true });
      return 'draft';
    } catch {
      // The editor can close between the selection event and the click.
    }
  }
  try {
    return await copy(text) ? 'clipboard' : 'failed';
  } catch {
    return 'failed';
  }
}
