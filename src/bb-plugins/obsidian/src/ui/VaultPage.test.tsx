// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rpcContract, type GraphNode } from '../../contracts.ts';
import { updateVaultUi } from './store.ts';
import { VaultPage } from './VaultPage.tsx';

const VAULT = '/synthetic/vault';

const node = (id: string): GraphNode => ({
  id: `notes/${id}.md`,
  label: id,
  relPath: `notes/${id}.md`,
  absolutePath: `${VAULT}/notes/${id}.md`,
  noteType: null,
  degree: 1,
  hop: 0,
  exists: true,
});

const graphOf = (nodes: GraphNode[]) => ({
  vaultRoot: VAULT,
  vaultName: 'Synthetic',
  hostId: 'host_synthetic',
  nodes,
  edges: nodes.length > 1 ? [{ source: nodes[0]!.id, target: nodes[1]!.id }] : [],
  totalNotes: 2,
  totalLinked: 2,
  truncated: false,
  typeCounts: {},
  topTags: [],
});

/** jsdom has no canvas. Accepts every call and draws nothing. */
const context = new Proxy({}, {
  get: (_, key) => {
    if (key === 'measureText') return () => ({ width: 40 });
    if (key === 'createRadialGradient') return () => ({ addColorStop: () => {} });
    return () => {};
  },
  set: () => true,
});

let frames: FrameRequestCallback[] = [];
const runFrames = (count: number) => act(() => {
  for (let i = 0; i < count; i += 1) for (const frame of frames.splice(0)) frame(0);
});

/** Renders the vault graph. A search for "nothing" matches no notes. */
async function open() {
  const { container } = renderSlot({ component: VaultPage }, {}, {
    rpc: {
      listVaults: () => ({ vaults: [] }),
      getVaultGraph: input => {
        const { query } = rpcContract.getVaultGraph.input.parse(input);
        return graphOf(query === 'nothing' ? [] : [node('alpha'), node('beta')]);
      },
    },
  });
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 0); }); });
  runFrames(2);
  return container.querySelector('canvas')!;
}
const search = (searchQuery: string) => act(async () => {
  updateVaultUi({ searchQuery });
  await new Promise(resolve => { setTimeout(resolve, 0); });
});
const zoomText = () => screen.getByRole('button', { name: 'Reset zoom' }).textContent;
/** False when the graph took the key. */
const press = (target: Element, init: KeyboardEventInit) => fireEvent.keyDown(target, init);

beforeEach(() => {
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  vi.stubGlobal('cancelAnimationFrame', () => { frames = []; });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  updateVaultUi({ selectedVaultRoot: VAULT, focusedNodeId: null, searchQuery: '' });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('VaultPage camera', () => {
  it('leaves every key alone while no notes match', async () => {
    updateVaultUi({ searchQuery: 'nothing' });
    const canvas = await open();
    canvas.focus();
    expect(press(canvas, { key: 'ArrowDown', shiftKey: true })).toBe(true);
    expect(press(canvas, { key: 'Escape' })).toBe(true);
  });

  it('forgets a camera move when the results become empty', async () => {
    const canvas = await open();
    canvas.focus();
    expect(press(canvas, { key: 'ArrowDown', shiftKey: true })).toBe(false);
    await search('nothing');
    expect(press(canvas, { key: 'Escape' })).toBe(true);
    await search('');
    expect(press(canvas, { key: 'Escape' })).toBe(true);
  });

  it('resets on Escape from a zoom button, then leaves the next Escape alone', async () => {
    await open();
    const fitted = zoomText();
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    zoomIn.focus();
    fireEvent.click(zoomIn);
    runFrames(60);
    expect(zoomText()).not.toBe(fitted);

    expect(press(zoomIn, { key: 'Escape' })).toBe(false);
    runFrames(60);
    expect(zoomText()).toBe(fitted);
    expect(press(zoomIn, { key: 'Escape' })).toBe(true);
  });

  it('shows the exact zoom at both limits', async () => {
    await open();
    for (const [name, limit] of [['Zoom out', '20%'], ['Zoom in', '800%']] as const) {
      for (let i = 0; i < 30; i += 1) {
        fireEvent.click(screen.getByRole('button', { name }));
        runFrames(40);
      }
      expect(zoomText()).toBe(limit);
    }
  });

  it('moves the camera at once under reduced motion', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await open();
    const fitted = parseInt(zoomText() ?? '', 10);
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    runFrames(2);
    expect(Math.abs(parseInt(zoomText() ?? '', 10) - fitted * 1.25)).toBeLessThanOrEqual(1);
  });
});
