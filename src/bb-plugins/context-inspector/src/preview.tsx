import { useMemo } from 'react';
import { ContextPanel } from './context-panel';
import { previewData, type PreviewFixture } from './preview-fixtures';
import type { StripMode } from './temporal-strip';
import type { FocusId } from './treemap';

export interface ContextInspectorPreviewProps {
  fixture?: PreviewFixture;
  /** The side panel's width in pixels. Leave out to fill the container. */
  width?: number;
  mode?: StripMode;
  pin?: FocusId | null;
  /** Opens the Raw reader at this part. Codex only. */
  raw?: number;
}
/** The real panel over synthetic data. Nothing here or below imports a BB hook, so any React page can mount it. */
export function ContextInspectorPreview({ fixture = 'claude', width, mode, pin, raw: initialRaw }: ContextInspectorPreviewProps) {
  const { view, timeline, raw, measured } = useMemo(() => previewData(fixture), [fixture]);
  return <div style={{ width, height: '100%' }}><ContextPanel key={fixture} view={view} timeline={timeline} raw={raw} measure={() => measured} initialMode={mode} initialPin={pin} initialRaw={initialRaw}
    onExport={async () => ({ path: '/home/demo/.bb/context-inspector/exports/thread-demo', files: ['context.json', 'manifest.json'], hasRequest: raw !== null })} /></div>;
}
