// Stand-ins for the two components BB supplies at run time, so the real panel draws outside BB.
// They follow BB's sizes and row markup; colours inside a line are not reproduced.
import * as React from 'react';
import type { DiffProps, ExperimentalIconProps } from '@get-bb/plugin-sdk/app';
import { parseHunks, type HunkLine } from './hunks.ts';

const paths: Record<string, string> = {
  ArrowReloadHorizontal: 'M3 8a5 5 0 0 1 9-3M13 8a5 5 0 0 1-9 3M12 2v3H9M4 14v-3h3',
  ChevronDown: 'M4 6l4 4 4-4', ChevronRight: 'M6 4l4 4-4 4', ChevronsDown: 'M4 4l4 4 4-4M4 8l4 4 4-4', ChevronsUp: 'M4 8l4-4 4 4M4 12l4-4 4 4',
  Columns2: 'M2.5 3h11v10h-11zM8 3v10', Rows2: 'M2.5 3h11v10h-11zM2.5 8h11',
};
function PreviewIcon({ name, className }: ExperimentalIconProps) {
  return <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[String(name)] ?? ''} />
  </svg>;
}

const types = { add: 'change-addition', del: 'change-deletion', context: 'context' };
function Side({ line, side }: { line: HunkLine | null; side: 'old' | 'new' }) {
  const number = line && (side === 'old' ? line.oldLine : line.newLine);
  return <div className="dvp-row" data-line={number ?? undefined} data-line-type={line ? types[line.kind] : 'buffer'}>
    <span className="dvp-number">{number}</span><span className="dvp-text">{line?.text}</span>
  </div>;
}
/** Each removal beside the addition that replaces it. */
function pairs(lines: readonly HunkLine[]): [HunkLine | null, HunkLine | null][] {
  const rows: [HunkLine | null, HunkLine | null][] = [];
  let dels: HunkLine[] = [], adds: HunkLine[] = [];
  const flush = () => { for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push([dels[i] ?? null, adds[i] ?? null]); dels = []; adds = []; };
  for (const line of lines) {
    if (line.kind === 'del') dels.push(line);
    else if (line.kind === 'add') adds.push(line);
    else { flush(); rows.push([line, line]); }
  }
  flush();
  return rows;
}
export function PreviewDiff({ patch, view = 'unified', overflow = 'scroll', className }: DiffProps) {
  return <div className={`dvp-diff ${className ?? ''}`} data-view={view} data-overflow={overflow}>
    {parseHunks(patch).map((lines, i) => <React.Fragment key={i}>
      <div className="dvp-separator">{lines[0] && `Line ${lines[0].newLine ?? lines[0].oldLine}`}</div>
      {view === 'split' ? <div className="dvp-sides">
        <div data-deletions="">{pairs(lines).map(([line], row) => <Side key={row} line={line} side="old" />)}</div>
        <div data-additions="">{pairs(lines).map(([, line], row) => <Side key={row} line={line} side="new" />)}</div>
      </div> : lines.map((line, row) => <Side key={row} line={line} side={line.kind === 'del' ? 'old' : 'new'} />)}
    </React.Fragment>)}
  </div>;
}

/** Fill BB's plugin runtime where there is none. Inside BB, its own components draw instead. */
export function installPreviewRuntime() {
  if (Reflect.has(globalThis, '__bbPluginRuntime')) return;
  Reflect.set(globalThis, '__bbPluginRuntime', { react: React, pluginSdkApp: { experimental_Diff: PreviewDiff, experimental_Icon: PreviewIcon } });
}
