// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { CapsuleView } from './activity';
import { Capsule } from './capsule';

const css = readFileSync(join(import.meta.dirname, 'app.css'), 'utf8');

/** jsdom has no layout, so keep the lane's container rules that match `width` and drop the rest. */
function cssAt(width: number) {
  let result = '';
  let rest = css;
  while (true) {
    const rule = /@container wt-lane \(max-width: (\d+)px\) \{/.exec(rest);
    if (!rule) return result + rest;
    const start = rule.index + rule[0].length;
    let end = start;
    for (let depth = 1; depth; end++) depth += rest[end] === '{' ? 1 : rest[end] === '}' ? -1 : 0;
    result += rest.slice(0, rule.index) + (width <= Number(rule[1]) ? rest.slice(start, end - 1) : '');
    rest = rest.slice(end);
  }
}

const style = document.createElement('style');
beforeEach(() => { document.head.append(style); });
afterEach(() => { style.remove(); });

const none = { running: 0, workflows: 0, approvals: 0, questions: 0, requests: 0, failed: 0, stalled: 0, quiet: 0 };
type Case = Partial<Pick<CapsuleView, 'place' | 'also'>> & { counts: Partial<typeof none> };

/** The parts that stay on screen. A compact stale marker reads as its icon. */
function visible(width: number, { counts, ...view }: Case) {
  style.textContent = cssAt(width);
  const slot = renderSlot({ component: Capsule }, {
    ...view, counts: { ...none, ...counts }, stale: true, busy: false, open: false, onOpen: () => {},
  });
  const shows = (element: Element) => getComputedStyle(element).display !== 'none';
  try {
    return Array.from(slot.container.querySelectorAll('.wt-part')).filter(shows).map(part =>
      Array.from(part.children).filter(shows).map(child => child instanceof SVGElement ? 'icon' : child.textContent).join(' '));
  } finally { slot.unmount(); }
}

const failedElsewhere = { status: 'failed', count: 2 } as const;
const stalledElsewhere = { status: 'stalled', count: 1 } as const;

test.each([
  ['one alert', 315, { counts: { failed: 1 } }, ['1 failed', 'stale']],
  ['one alert', 350, { counts: { failed: 1 } }, ['1 failed', 'stale']],
  ['remote work', 350, { place: 'elsewhere', counts: { approvals: 1, running: 3, workflows: 1 } }, ['1 approval', 'elsewhere', 'stale']],
  ['decisions and remote failures', 315, { counts: { approvals: 1, questions: 1, failed: 1 }, also: failedElsewhere },
    ['1 approval', '1 question', '2 elsewhere', 'icon']],
  ['decisions and remote stalls', 315, { counts: { approvals: 1, questions: 1, stalled: 1 }, also: stalledElsewhere },
    ['1 approval', '1 question', '1 elsewhere', 'icon']],
  ['decisions and remote failures', 350, { counts: { approvals: 1, questions: 1 }, also: failedElsewhere },
    ['1 approval', '1 question', '2 elsewhere', 'icon']],
  ['every alert', 350, { counts: { approvals: 1, questions: 1, requests: 1, failed: 1, stalled: 1 }, also: failedElsewhere },
    ['1 approval', '1 question', '2 elsewhere', 'icon']],
  ['every alert', 440, { counts: { approvals: 1, questions: 1, requests: 1, failed: 1, stalled: 1 } },
    ['1 approval', '1 question', '1 request', 'icon']],
  ['every alert', 800, { counts: { approvals: 1, failed: 1, stalled: 1 }, also: failedElsewhere },
    ['1 approval', '1 failed', '1 stalled', '2 elsewhere', 'stale']],
] satisfies [string, number, Case, string[]][])('partial data with %s stays marked at %ipx', (_, width, view, parts) => {
  expect(visible(width, view)).toEqual(parts);
});
