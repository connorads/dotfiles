// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest';
import { canQuickLook, copyDiagram, emptyDiagram, naturalSize, readDiagram, retainDiagram, watchDiagram } from './diagram-quicklook.ts';

afterEach(() => document.body.replaceChildren());

const svg = (label: string, id = 'bb-mermaid-r1-1') => `<svg id="${id}" viewBox="0 0 700 216" width="100%" style="max-width: 700px"><style>#${id} .node{fill:red}</style><defs><marker id="${id}_end"></marker></defs><path marker-end="url(#${id}_end)"></path><text>${label}</text></svg>`;
/** The markup BB 0.52 gives a Mermaid block. */
const block = (inner: string) => `<div class="rounded-md border"><div><span class="font-mono">mermaid</span></div>${inner}</div>`;
const rendered = (label: string, id?: string) => block(`<div><div role="img" aria-label="Mermaid diagram">${svg(label, id)}</div></div>`);
const asSource = block('<pre><code class="font-mono text-xs language-mermaid">flowchart</code></pre>');

function host(html: string) {
  const element = document.body.appendChild(document.createElement('div'));
  element.innerHTML = html;
  return element;
}

describe('readDiagram', () => {
  test('reads the diagram at its place in the message', () => {
    const element = host(rendered('one', 'a') + rendered('two', 'b'));
    const frame = readDiagram(element, 1, 2);
    expect(frame.kind === 'rendered' && frame.svg.textContent).toContain('two');
  });
  test('reports a block BB shows as source as failed, and a missing one as gone', () => {
    expect(readDiagram(host(asSource), 0, 1).kind).toBe('failed');
    expect(readDiagram(host('<p>Text</p>'), 0, 1).kind).toBe('gone');
  });
  test('does not guess when the message shows fewer diagrams than it should', () => {
    expect(readDiagram(host(rendered('one')), 0, 2).kind).toBe('gone');
  });
});

describe('retainDiagram', () => {
  const good = { kind: 'rendered', svg: 'A' } as const;
  test('holds the last good diagram through a syntax error and a removed block', () => {
    const shown = retainDiagram(emptyDiagram<string>(), good);
    expect(shown).toEqual({ lastGood: 'A', held: null });
    expect(retainDiagram(shown, { kind: 'failed' })).toEqual({ lastGood: 'A', held: 'failed' });
    expect(retainDiagram(shown, { kind: 'gone' })).toEqual({ lastGood: 'A', held: 'gone' });
  });
  test('takes the next good diagram', () => {
    const held = retainDiagram({ lastGood: 'A', held: null }, { kind: 'failed' });
    expect(retainDiagram(held, { kind: 'rendered', svg: 'B' })).toEqual({ lastGood: 'B', held: null });
  });
  test('an unchanged frame returns the same state', () => {
    const shown = retainDiagram(emptyDiagram<string>(), good);
    expect(retainDiagram(shown, good)).toBe(shown);
  });
});

test('watchDiagram keeps the picture while a stream breaks it, then follows the fix', async () => {
  const element = host(rendered('first'));
  const seen: [string | undefined, string | null][] = [];
  const stop = watchDiagram(element, 0, 1, state => seen.push([state.lastGood?.querySelector('text')?.textContent ?? undefined, state.held]));
  element.innerHTML = asSource;
  await Promise.resolve();
  element.innerHTML = rendered('second');
  await Promise.resolve();
  stop();
  element.innerHTML = rendered('third');
  await Promise.resolve();
  expect(seen).toEqual([['first', null], ['first', 'failed'], ['second', null]]);
});

test('a copy has its own IDs, so its styles and arrows outlive the original', () => {
  const source = host(svg('x')).querySelector('svg');
  if (!source) throw new Error('no svg');
  source.setAttribute('data-mq-away', '');
  const copy = copyDiagram(source);
  expect(copy.id).not.toBe(source.id);
  expect(copy.hasAttribute('data-mq-away')).toBe(false);
  expect(copy.querySelector('style')?.textContent).toBe(`#${copy.id} .node{fill:red}`);
  expect(copy.querySelector('path')?.getAttribute('marker-end')).toBe(`url(#${copy.querySelector('marker')?.id})`);
  expect(source.id).toBe('bb-mermaid-r1-1');
});

test('naturalSize comes from the viewBox', () => {
  const source = host(svg('x')).querySelector('svg');
  expect(source && naturalSize(source)).toEqual({ width: 700, height: 216 });
});

describe('canQuickLook', () => {
  const space = (target: Element, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  test('takes Space from the page and from an empty composer', () => {
    expect(canQuickLook(space(document.body))).toBe(true);
    expect(canQuickLook(space(host('<div data-app-composer><div contenteditable="true"><p><br></p></div></div>').querySelector('[contenteditable]') ?? document.body))).toBe(true);
  });
  test('never takes a space from a draft, a field, a button or a modal', () => {
    const inside = (html: string, selector: string) => canQuickLook(space(host(html).querySelector(selector) ?? document.body));
    expect(inside('<div data-app-composer><div contenteditable="true"><p>Hello</p></div></div>', 'p')).toBe(false);
    expect(inside('<div data-app-composer><input></div>', 'input')).toBe(false);
    expect(inside('<input type="search">', 'input')).toBe(false);
    expect(inside('<button>Go</button>', 'button')).toBe(false);
    host('<div role="dialog" aria-modal="true"></div>');
    expect(canQuickLook(space(document.body))).toBe(false);
  });
  test('an empty field that is not the composer keeps its first space', () => {
    const inside = (html: string, selector: string) => canQuickLook(space(host(html).querySelector(selector) ?? document.body));
    expect(inside('<textarea></textarea>', 'textarea')).toBe(false);
    expect(inside('<div contenteditable="true"></div>', '[contenteditable]')).toBe(false);
    expect(inside('<div data-app-composer><div data-queued-message-inline-editor><div contenteditable="true"></div></div></div>', '[contenteditable]')).toBe(false);
    expect(inside('<div data-app-composer><textarea></textarea></div>', 'textarea')).toBe(true);
  });
  test('ignores shortcuts, repeats, composition and handled keys', () => {
    expect(canQuickLook(space(document.body, { metaKey: true }))).toBe(false);
    expect(canQuickLook(space(document.body, { shiftKey: true }))).toBe(false);
    expect(canQuickLook(space(document.body, { repeat: true }))).toBe(false);
    expect(canQuickLook(space(document.body, { isComposing: true }))).toBe(false);
    const handled = space(document.body);
    handled.preventDefault();
    expect(canQuickLook(handled)).toBe(false);
  });
});
