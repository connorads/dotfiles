import type { PluginBrowserBbSdk } from '@get-bb/plugin-sdk/app';
import type { Notice } from './attention.ts';

export type Alert = Notice & {
  open: () => void;
};

type ListInteractions = (threadId: string) => Promise<readonly { id: string; status: string }[]>;

export function noticeQueue(render: (item: Alert | undefined, waiting: number) => void, held: () => boolean) {
  let waiting: Alert[] = [];
  let current: Alert | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function show(item: Alert | undefined) {
    clearTimeout(timer);
    current = item;
    if (item) timer = setTimeout(() => {
      timer = undefined;
      release();
    }, 6500);
    render(item, waiting.length);
  }

  function dismiss() {
    show(waiting.shift());
  }

  function release() {
    if (current && !timer && !held()) dismiss();
  }

  function withdraw(ids: Set<string>) {
    const settled = (item: Alert) => 'interactionId' in item && ids.has(item.interactionId);
    const count = waiting.length;
    waiting = waiting.filter(item => !settled(item));
    if (current && settled(current)) dismiss();
    else if (count !== waiting.length) render(current, waiting.length);
  }

  async function refresh(list: ListInteractions, threadId?: string) {
    // Limit each read to the prompts already present when it began.
    const tracked = new Map<string, Set<string>>();
    for (const item of [current, ...waiting]) {
      if (!item || !('interactionId' in item) || (threadId && item.threadId !== threadId)) continue;
      const ids = tracked.get(item.threadId) ?? new Set<string>();
      ids.add(item.interactionId);
      tracked.set(item.threadId, ids);
    }
    await Promise.all([...tracked].map(async ([id, ids]) => {
      const rows = await list(id).catch(() => undefined);
      if (!rows) return;
      for (const row of rows) if (row.status === 'pending') ids.delete(row.id);
      if (ids.size) withdraw(ids);
    }));
  }

  return {
    refresh,
    add(item: Alert) {
      if (!current) return show(item);
      if (item.cue === 'SubagentDone') return;
      if (!held() && current.cue === 'SubagentDone') return show(item);
      waiting.push(item);
      render(current, waiting.length);
    },
    open() {
      const item = current;
      dismiss();
      item?.open();
    },
    dismiss,
    release,
    dispose() {
      clearTimeout(timer);
      current = undefined;
      waiting = [];
    },
  };
}

const labels = {
  Request: 'Action needed', SubagentDone: 'Worker finished', Question: 'Input requested',
  Permission: 'Approval needed', Error: 'Thread failed',
} satisfies Record<Notice['cue'], string>;

export function noticeText(item: Notice, waiting: number) {
  return { label: labels[item.cue], title: ' · ' + item.title, more: waiting ? ' · ' + waiting + ' more' : '' };
}

export function noticeReceiver(queue: ReturnType<typeof noticeQueue>, signal: AbortSignal) {
  let watching = false;
  return function show(item: Alert, sdk: PluginBrowserBbSdk) {
    queue.add(item);
    if (!('interactionId' in item)) return;
    const list = (threadId: string) => sdk.threads.interactions.list({ threadId, signal });
    if (!watching) {
      watching = true;
      signal.addEventListener('abort', sdk.subscribe({
        event: 'thread:changed',
        callback({ id, changes, metadata }) {
          const deleted = changes.includes('thread-deleted');
          if (!deleted && !changes.includes('interactions-changed')) return;
          const cleared = id && (deleted || metadata?.hasPendingInteraction === false);
          void queue.refresh(cleared ? async () => [] : list, id);
        },
      }));
      signal.addEventListener('abort', sdk.subscribe({
        event: 'realtime:connection',
        callback({ reconnected }) {
          if (reconnected) void queue.refresh(list);
        },
      }));
    }
    // A fast reply can arrive before the first notice reaches this window.
    void queue.refresh(list, item.threadId);
  };
}

export function mountNotices(signal: AbortSignal) {
  const region = document.createElement('div');
  region.role = 'status';
  region.className = 'wa-thread-notice';
  region.hidden = true;
  const link = document.createElement('button');
  const close = document.createElement('button');
  link.type = close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss notification');
  const label = document.createElement('span');
  const title = document.createElement('span');
  const more = document.createElement('span');
  label.className = 'wa-label';
  more.className = 'wa-more';
  link.append(label, title, more);
  region.append(link, close);
  document.body.append(region);

  const queue = noticeQueue((item, waiting) => {
    region.hidden = !item;
    if (!item) return;
    region.dataset.cue = item.cue;
    const text = noticeText(item, waiting);
    label.textContent = text.label;
    title.textContent = text.title;
    more.textContent = text.more;
  }, () => region.contains(document.activeElement) || region.matches(':hover'));
  link.onclick = () => queue.open();
  close.onclick = () => queue.dismiss();
  region.onmouseleave = () => queue.release();
  region.addEventListener('focusout', () => queueMicrotask(() => queue.release()));
  region.onkeydown = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    queue.dismiss();
  };
  return {
    show: noticeReceiver(queue, signal),
    dispose() {
      queue.dispose();
      region.remove();
    },
  };
}
