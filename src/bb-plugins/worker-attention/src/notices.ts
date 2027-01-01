import type { Notice } from './attention.ts';

export interface Alert extends Notice {
  open: () => void;
}

export function noticeQueue(render: (item: Alert | undefined, waiting: number) => void, held: () => boolean) {
  const waiting: Alert[] = [];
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

  return {
    add(item: Alert) {
      if (!current) return show(item);
      if (item.cue === 'Done' || item.cue === 'SubagentDone') return;
      if (!held() && (current.cue === 'Done' || current.cue === 'SubagentDone')) return show(item);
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
    dispose() { clearTimeout(timer); },
  };
}

const labels = {
  Done: 'Thread finished', SubagentDone: 'Worker finished', Question: 'Input requested',
  Permission: 'Approval needed', Error: 'Thread failed',
} satisfies Record<Notice['cue'], string>;

export function noticeText(item: Notice, waiting: number) {
  return { label: labels[item.cue], title: ' · ' + item.title, more: waiting ? ' · ' + waiting + ' more' : '' };
}

export function mountNotices() {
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
    show: (item: Alert) => queue.add(item),
    dispose() {
      queue.dispose();
      region.remove();
    },
  };
}
