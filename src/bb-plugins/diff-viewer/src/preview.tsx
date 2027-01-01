import { useMemo, useState } from 'react';
import { DiffPanelContent, type Rpc } from '../panel.tsx';
import { viewKey } from '../use-view-mode.ts';
import type { DiffViewMode } from '@get-bb/plugin-sdk/app';
import type { ScopeKind } from '../contracts.ts';
import { previewLoad } from './preview-fixtures.ts';
import { installPreviewRuntime } from './preview-runtime.tsx';
import type { Store, Stores } from './store.ts';
import '../app.css';
import './preview.css';

installPreviewRuntime();

const memoryStore = (entries: [string, string][] = []): Store => {
  const values = new Map(entries);
  return { get: key => values.get(key) ?? null, set: (key, value) => { values.set(key, value); } };
};
const kindOf = (input: unknown): ScopeKind => {
  const kind = (input as { scope?: { kind?: ScopeKind } }).scope?.kind;
  return kind ?? 'uncommitted';
};
/** Answers from the fixtures, with no BB server. */
const rpc = {
  call: async (method: string, input: unknown) =>
    method === 'load' ? previewLoad(kindOf(input)) : method === 'file' ? { kind: 'empty' } : `print-${kindOf(input)}`,
} as Rpc;

/**
 * The real Diff Viewer panel over made-up changes. The slider resizes the panel across the 680px
 * point where a split view turns unified. The panel's own button, or `s`, picks the saved view.
 */
export function DiffViewerPreview({ theme = 'dark', view = 'split', width: startWidth = 860, height = 720 }: {
  theme?: 'light' | 'dark'; view?: DiffViewMode; width?: number; height?: number;
}) {
  const [width, setWidth] = useState(startWidth);
  const stores = useMemo<Stores>(() => ({ lasting: memoryStore([[viewKey, view]]), session: memoryStore() }), [view]);
  return <div className={`dv-preview ${theme}`}>
    <label className="dv-preview-width">Panel width
      <input type="range" min={360} max={1200} value={width} onChange={event => setWidth(Number(event.target.value))} />
      <output>{width}px</output>
    </label>
    <div className="dv-preview-panel" style={{ width, height }}>
      <DiffPanelContent key={view} threadId="thr_example" review={null} rpc={rpc} stores={stores} />
    </div>
  </div>;
}
