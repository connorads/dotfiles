import type { PluginBrowserBbSdk } from '@get-bb/plugin-sdk/app';

/** Where a fork opens. `switch` shows it in the focused pane; `sidebar` opens it in the focused thread's side panel. */
export type Placement = 'switch' | 'sidebar';

export type ReasoningLevel = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'ultracode';

export interface ModelChoice {
  model: string;
  label: string;
  reasoningLevel?: ReasoningLevel;
}

export interface ForkPlan {
  sourceThreadId: string;
  /** Fork after the source turn holding this event sequence. Omitted forks the tip. */
  sourceSeqEnd?: number;
  placement: Placement;
  model?: ModelChoice;
}

type ForkSdk = Pick<PluginBrowserBbSdk, 'threads'>;
type TimelineSdk = Pick<PluginBrowserBbSdk['threads'], 'timeline'>;

const MAX_TIMELINE_PAGES = 100;

interface TimelineRowLike {
  id: string;
  kind: string;
  sourceSeqEnd?: number;
  children?: readonly TimelineRowLike[] | null;
}

function findMessageSeqEnd(rows: readonly TimelineRowLike[], messageId: string): number | null {
  for (const row of rows) {
    if (row.kind === 'conversation' && row.id === messageId && typeof row.sourceSeqEnd === 'number') {
      return row.sourceSeqEnd;
    }
    if (row.kind === 'turn' && row.children) {
      const nested = findMessageSeqEnd(row.children, messageId);
      if (nested !== null) return nested;
    }
  }
  return null;
}

/** Walks newest timeline pages backwards to locate a conversation row's `sourceSeqEnd`. */
export async function resolveMessageSeqEnd(threads: TimelineSdk, threadId: string, messageId: string): Promise<number | null> {
  let cursor: { anchorId: string; anchorSeq: number } | null = null;
  for (let page = 0; page < MAX_TIMELINE_PAGES; page++) {
    const result: Awaited<ReturnType<TimelineSdk['timeline']>> = await threads.timeline({
      threadId,
      deferContent: 'true',
      includeNestedRows: 'true',
      segmentLimit: '20',
      ...(cursor ? { beforeAnchorId: cursor.anchorId, beforeAnchorSeq: String(cursor.anchorSeq) } : {}),
    });
    const seq = findMessageSeqEnd(result.rows as readonly TimelineRowLike[], messageId);
    if (seq !== null) return seq;
    cursor = result.timelinePage.olderCursor;
    if (!cursor) break;
  }
  return null;
}

export const CHOICES = [
  { id: 'switch', label: 'Fork in new chat', icon: 'Fork' },
  { id: 'sidebar', label: 'Fork in side panel', icon: 'SideChat' },
] as const;

export function planForChoice(sourceThreadId: string, choice: string | undefined): ForkPlan | null {
  switch (choice) {
    case 'switch':
    case 'sidebar':
      return { sourceThreadId, placement: choice };
    default:
      return null;
  }
}

export interface Forked { id: string; title: string | null }

/** Shows a fork in a side panel tab; false when BB has no side panel to open. */
export type OpenPanel = (fork: Forked) => boolean;

/** Records the created fork via `onCreated` so a caller can report a fork made before a later failure. */
export async function forkThread(sdk: ForkSdk, plan: ForkPlan, onCreated?: (forked: Forked) => void): Promise<Forked> {
  const created = await sdk.threads.fork({
    sourceThreadId: plan.sourceThreadId,
    ...(plan.sourceSeqEnd === undefined ? {} : { sourceSeqEnd: plan.sourceSeqEnd }),
  });
  const forked: Forked = { id: created.id, title: created.title };
  onCreated?.(forked);
  if (plan.model) {
    await sdk.threads.update({
      threadId: forked.id,
      model: plan.model.model,
      ...(plan.model.reasoningLevel ? { reasoningLevel: plan.model.reasoningLevel } : {}),
    });
  }
  if (plan.placement === 'switch') {
    await sdk.threads.open({ threadId: forked.id, split: 'replace', file: null });
  }
  return forked;
}

export type Notice =
  | { kind: 'busy' }
  | { kind: 'info'; message: string }
  | { kind: 'error'; message: string }
  | null;

function doneMessage(plan: ForkPlan, forked: Forked, openPanel: OpenPanel): string | null {
  if (plan.placement === 'sidebar') {
    return openPanel(forked) ? null : 'No side panel here. The fork is in the sidebar.';
  }
  return `Now in ${forked.title ? `fork ${forked.title}` : 'the fork'}. Original kept in the sidebar.`;
}

// One fork at a time: a held or repeated shortcut would otherwise clone the session twice.
export function createForker() {
  let attached: ForkSdk | null = null;
  let notice: Notice = null;
  let busy = false;
  const listeners = new Set<() => void>();
  const show = (next: Notice) => {
    notice = next;
    for (const listener of listeners) listener();
  };
  return {
    attach(next: ForkSdk) {
      attached = next;
      return () => { if (attached === next) attached = null; };
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notice: () => notice,
    show,
    dismiss: () => show(null),
    /** `openPanel` comes from the caller: only BB's action contexts reach the focused thread's side panel. */
    async run(plan: ForkPlan, openPanel: OpenPanel, sdk = attached): Promise<void> {
      if (busy) return;
      if (!sdk) return show({ kind: 'error', message: 'Fork is still loading. Try again.' });
      busy = true;
      show({ kind: 'busy' });
      let created = false;
      try {
        const forked = await forkThread(sdk, plan, () => { created = true; });
        const message = doneMessage(plan, forked, openPanel);
        show(message ? { kind: 'info', message } : null);
      } catch (cause) {
        // A fork BB already made is kept; saying so stops a retry from duplicating it.
        const reason = cause instanceof Error ? cause.message : String(cause);
        const prefix = created ? 'Made the fork, then failed' : 'Fork failed';
        show({ kind: 'error', message: `${prefix}: ${reason}` });
      } finally {
        busy = false;
      }
    },
  };
}
