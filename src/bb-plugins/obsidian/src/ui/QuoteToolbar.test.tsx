// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderSlot, type RenderSlotOptions } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuoteToolbar } from './QuoteToolbar.tsx';

function Note() {
  const root = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  return (
    <div ref={root}>
      <article ref={article} data-obs-source="/synthetic/vault/notes/alpha.md">
        <p data-testid="first">Synthetic latency fell to 224 ms.</p>
        <p data-testid="second">The second paragraph.</p>
        <div data-obs-source="/synthetic/vault/notes/beta.md">
          <p data-testid="embedded">Text from the embedded note.</p>
        </div>
        <p data-testid="last">The last paragraph.</p>
      </article>
      <p data-testid="outside">Linked mentions</p>
      <QuoteToolbar rootRef={root} articleRef={article} workspaceRoot="/synthetic/vault" />
    </div>
  );
}

const box = { x: 0, y: 0, left: 100, top: 200, right: 300, bottom: 224, width: 200, height: 24, toJSON: () => ({}) };

function select(testId: string, start = 0, end?: number) {
  const text = screen.getByTestId(testId).firstChild!;
  act(() => {
    document.getSelection()!.setBaseAndExtent(text, start, text, end ?? text.textContent!.length);
    document.dispatchEvent(new Event('selectionchange'));
  });
}
function selectAcross(startId: string, endId: string, end?: number) {
  const text = screen.getByTestId(endId).firstChild!;
  act(() => {
    document.getSelection()!.setBaseAndExtent(
      screen.getByTestId(startId).firstChild!, 0, text, end ?? text.textContent!.length,
    );
    document.dispatchEvent(new Event('selectionchange'));
  });
}
function clearSelection() {
  act(() => {
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
}
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const toolbar = () => screen.queryByRole('toolbar', { name: 'Quote selection' });
const render = (options?: RenderSlotOptions) => renderSlot({ component: Note }, {}, options);

// jsdom has no PointerEvent.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  // jsdom has no layout.
  Range.prototype.getBoundingClientRect = () => box;
  Range.prototype.getClientRects = () => Object.assign([box], { item: () => box });
});
afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('QuoteToolbar', () => {
  it('opens 150 ms after the selection last changed', async () => {
    render();
    select('first', 0, 9);
    await wait(100);
    select('first', 0, 17);
    await wait(149);
    expect(toolbar()).toBeNull();
    await wait(1);
    expect(toolbar()).not.toBeNull();
  });

  it('waits for the pointer to let go', async () => {
    render();
    fireEvent.pointerDown(screen.getByTestId('first'), { button: 0, isPrimary: true });
    select('first');
    await wait(500);
    expect(toolbar()).toBeNull();
    fireEvent.pointerUp(window);
    await wait(150);
    expect(toolbar()).not.toBeNull();
  });

  it('ignores a selection outside the note', async () => {
    render();
    select('outside');
    await wait(200);
    expect(toolbar()).toBeNull();
  });

  it('keeps Escape to itself and does not reopen for the same selection', async () => {
    render();
    const reachedPanel = vi.fn();
    document.body.addEventListener('keydown', reachedPanel);
    select('first');
    await wait(150);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(toolbar()).toBeNull();
    expect(reachedPanel).not.toHaveBeenCalled();

    select('first');
    await wait(200);
    expect(toolbar()).toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(reachedPanel).toHaveBeenCalledOnce();
    document.body.removeEventListener('keydown', reachedPanel);

    select('second');
    await wait(150);
    expect(toolbar()).not.toBeNull();
  });

  it('adds the quote with its source to the composer on a click', async () => {
    const slot = render({ composer: { scope: { kind: 'thread', threadId: 'thr_synthetic', projectId: 'proj_synthetic', environmentId: null } } });
    select('first');
    await wait(150);
    fireEvent.click(screen.getByRole('button', { name: 'Quote' }));
    await wait(0);
    expect(slot.inspection.composer.text).toBe('From `notes/alpha.md`:\n\n> Synthetic latency fell to 224 ms.\n\n');
    expect(slot.inspection.experimental_clipboardWrites).toEqual([]);
    expect(screen.getByRole('status').textContent).toBe('Quoted in chat');

    await wait(1600);
    expect(toolbar()).toBeNull();
  });

  it('adds only the quote on an Alt+click, after what is already typed', async () => {
    const slot = render({ composer: { text: 'Compare this', scope: { kind: 'thread', threadId: 'thr_synthetic', projectId: 'proj_synthetic', environmentId: null } } });
    select('second');
    await wait(150);
    fireEvent.click(screen.getByRole('button', { name: 'Quote' }), { altKey: true });
    await wait(0);
    expect(slot.inspection.composer.text).toBe('Compare this\n\n> The second paragraph.\n\n');
  });

  describe('when the selection changes just before a click', () => {
    const composer = { scope: { kind: 'thread', threadId: 'thr_synthetic', projectId: 'proj_synthetic', environmentId: null } } as const;

    it('offers nothing until the new selection settles, then quotes only that', async () => {
      const slot = render({ composer });
      select('first');
      await wait(150);
      select('first', 0, 17);
      expect(toolbar()).toBeNull();
      await wait(150);
      fireEvent.click(screen.getByRole('button', { name: 'Quote' }), { altKey: true });
      await wait(0);
      expect(slot.inspection.composer.text).toBe('> Synthetic latency\n\n');
    });

    it('refuses a click that comes before the browser reports the change', async () => {
      const slot = render({ composer });
      select('first');
      await wait(150);
      const button = screen.getByRole('button', { name: 'Quote' });
      const text = screen.getByTestId('first').firstChild!;
      document.getSelection()!.setBaseAndExtent(text, 0, text, 9);
      fireEvent.click(button);
      await wait(0);
      expect(slot.inspection.composer.text).toBe('');
      expect(toolbar()).toBeNull();

      await wait(150);
      fireEvent.click(screen.getByRole('button', { name: 'Quote' }), { altKey: true });
      await wait(0);
      expect(slot.inspection.composer.text).toBe('> Synthetic\n\n');
    });
  });

  describe('beside an embedded note', () => {
    it('names the embedded note as the source of its own text', async () => {
      const slot = render({ composer: { scope: { kind: 'thread', threadId: 'thr_synthetic', projectId: 'proj_synthetic', environmentId: null } } });
      select('embedded');
      await wait(150);
      fireEvent.click(screen.getByRole('button', { name: 'Quote' }));
      await wait(0);
      expect(slot.inspection.composer.text).toBe('From `notes/beta.md`:\n\n> Text from the embedded note.\n\n');
    });

    it.each([
      ['into it', 'second', 'embedded'],
      ['out of it', 'embedded', 'last'],
      ['over it', 'second', 'last'],
    ])('offers nothing for a selection that runs %s', async (_, start, end) => {
      render();
      selectAcross(start, end);
      await wait(150);
      expect(toolbar()).toBeNull();
    });

    it.each([
      ['before the embedded note', 'second', 'embedded'],
      ['inside the embedded note', 'embedded', 'last'],
      ['at the end of the note', 'last', 'outside'],
    ])('accepts a triple-click %s, which ends at the start of the next block', async (_, start, end) => {
      render();
      selectAcross(start, end, 0);
      await wait(150);
      expect(toolbar()).not.toBeNull();
    });
  });

  it('closes when the selection clears', async () => {
    render();
    select('first');
    await wait(150);
    clearSelection();
    expect(toolbar()).toBeNull();
  });
});
