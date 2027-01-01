// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { MediaItem, MediaTurn } from './media-index.ts';
import type { ThreadMedia } from './media-store.ts';
import { MediaPanel, type MediaPanelProps } from './media-panel.tsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.body.replaceChildren(); });
const image = (id: string, name: string): MediaItem => ({ kind: 'image', id, rowId: 'r', name, origin: 'viewed', src: `/${name}` });
const diagram: MediaItem = { kind: 'diagram', id: 'm', rowId: 'r', name: 'flowchart', origin: 'inline', source: 'flowchart', ordinal: 0, total: 1 };
const turns: MediaTurn[] = [
  { key: 'a', number: 1, startedAt: 0, messageSeq: 3, replyId: null, items: [image('1', 'dark.png'), image('2', 'dark.png'), image('3', 'light.png')] },
  { key: 'b', number: 2, startedAt: 0, messageSeq: null, replyId: null, items: [diagram] },
];
function show(media: ThreadMedia = { status: 'ready', turns, history: 'complete' }, renderDiagram?: MediaPanelProps['renderDiagram']) {
  const ports = { onOpen: vi.fn(), onJump: vi.fn(), onRetry: vi.fn() };
  render(<MediaPanel media={media} renderDiagram={renderDiagram} {...ports} />);
  return ports;
}
const filter = (name: RegExp) => screen.getByRole('button', { name });

test('groups media by turn, newest last, each asset once', () => {
  show();
  const groups = screen.getAllByRole('region');
  expect(groups.map(group => group.getAttribute('aria-label'))).toEqual(['Turn 1', 'Turn 2']);
  expect(within(groups[0] ?? document.body).getAllByRole('button', { name: /^Open / })).toHaveLength(2);
});

test('filters by kind and by text', () => {
  show();
  expect(filter(/^All 3/).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(filter(/^Diagrams 1/));
  expect(screen.getAllByRole('region')).toHaveLength(1);
  fireEvent.click(filter(/^All/));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'light' } });
  expect(screen.getAllByRole('button', { name: /^Open / })).toHaveLength(1);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nope' } });
  expect(screen.getByText('No matching media in this thread.')).toBeTruthy();
});

test('opens an item among its turn, and jumps to a turn it can reach', () => {
  const { onOpen, onJump } = show();
  fireEvent.click(screen.getByRole('button', { name: /Open light\.png/ }));
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  const jumps = screen.getAllByRole('button', { name: /^Jump to turn/ });
  expect(jumps).toHaveLength(1);
  if (jumps[0]) fireEvent.click(jumps[0]);
  expect(onJump).toHaveBeenCalledWith(turns[0]);
});

test('tells loading, empty and failed apart', () => {
  show({ status: 'loading', turns: [], history: 'partial' });
  expect(screen.getByRole('status').textContent).toBe('Reading this thread…');
  cleanup();
  show({ status: 'ready', turns: [], history: 'complete' });
  expect(screen.getByText(/No media in this thread yet/)).toBeTruthy();
  cleanup();
  const { onRetry } = show({ status: 'failed', turns: [], history: 'partial' });
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(onRetry).toHaveBeenCalled();
});

test('gives a turn its time instead of a number until the start of the thread is known', () => {
  show({ status: 'loading', turns: turns.map(turn => ({ ...turn, number: null })), history: 'partial' });
  expect(screen.getAllByRole('region')[0]?.getAttribute('aria-label')).not.toMatch(/^Turn \d/);
});

describe('a row pictures its media', () => {
  const only = (item: MediaItem): ThreadMedia => ({ status: 'ready', history: 'complete', turns: [{ key: 'a', number: 1, startedAt: 0, messageSeq: 1, replyId: null, items: [item] }] });
  const drawing = <div role="img" aria-label="Mermaid diagram"><svg viewBox="0 0 100 50"><text>Drawn here</text></svg></div>;
  const page = (source: Extract<MediaItem, { kind: 'html' }>['page']): MediaItem => ({ kind: 'html', id: 'p', rowId: 'r', name: 'Token budget', origin: 'inline', page: source });
  const row = () => screen.getByRole('button', { name: /^Open / });

  test('with the drawing BB shows in chat', () => {
    const chat = document.body.appendChild(document.createElement('div'));
    chat.dataset.timelineRowId = 'r';
    chat.innerHTML = '<div role="img" aria-label="Mermaid diagram"><svg id="m" viewBox="0 0 70 20"><text>In chat</text></svg></div>';
    const renderDiagram = vi.fn(() => drawing);
    show(only(diagram), renderDiagram);
    expect(row().querySelector('svg text')?.textContent).toBe('In chat');
    expect(renderDiagram).not.toHaveBeenCalled();
    // The original keeps its ID to itself.
    expect(document.querySelectorAll('#m')).toHaveLength(1);
  });

  test('with its own drawing when the message is off the page, which nothing can reach', () => {
    show(only(diagram), () => drawing);
    expect(row().querySelector('svg text')?.textContent).toBe('Drawn here');
    expect(row().querySelector('[aria-label="Mermaid diagram"]')).toBeNull();
    expect(document.querySelector('[aria-label="Mermaid diagram"]')?.closest('[inert]')).not.toBeNull();
  });

  test('with an inert page that runs no scripts', () => {
    show(only(page({ kind: 'markup', markup: '<h2>Budget</h2><script>start()</script>' })));
    const frame = row().querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('');
    expect(frame?.hasAttribute('inert')).toBe(true);
    expect(frame?.srcdoc).toContain('<h2>Budget</h2>');
    expect(frame?.srcdoc).not.toContain('<script');
  });

  test('without asking another site for a page nobody opened', async () => {
    const own = '/api/v1/threads/thr_demo/thread-storage/files/budget.html';
    const fetchPage = vi.fn((_url: string) => Promise.resolve(new Response('<h2>Budget</h2>', { headers: { 'content-type': 'text/html; charset=utf-8' } })));
    vi.stubGlobal('fetch', fetchPage);
    show(only(page({ kind: 'url', url: 'https://example.com/budget.html' })));
    expect(row().querySelector('iframe')).toBeNull();
    cleanup();
    show(only(page({ kind: 'url', url: own })));
    await waitFor(() => expect(row().querySelector('iframe')?.srcdoc).toContain('<h2>Budget</h2>'));
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([new URL(own, location.href).href]);
  });

  test('and tells its kind or length once', () => {
    show(only(diagram));
    expect(row().textContent).toBe('flowchartLive SVG');
  });
});
