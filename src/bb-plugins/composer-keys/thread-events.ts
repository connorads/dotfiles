import type { useSdk } from '@get-bb/plugin-sdk/app';
import { promptsFromEvents, type EventRow, type Prompt } from './rewind.ts';

export type Sdk = ReturnType<typeof useSdk>;

// BB serves at most 100 events per request.
export const EVENT_PAGE = 100;

export async function loadPrompts(sdk: Sdk, threadId: string): Promise<Prompt[]> {
  const rows: EventRow[] = [];
  for (let afterSeq: string | undefined; ;) {
    const page = await sdk.threads.events.list({
      threadId, types: ['client/turn/requested'], order: 'asc', limit: String(EVENT_PAGE), ...afterSeq ? { afterSeq } : {},
    });
    rows.push(...page);
    const last = page.at(-1);
    if (!last || page.length < EVENT_PAGE) return promptsFromEvents(rows);
    afterSeq = String(last.seq);
  }
}
