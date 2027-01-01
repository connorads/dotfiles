import type { ReactNode } from 'react';
import type { FocusId } from './treemap';

type IconName = FocusId | 'chevron' | 'download' | 'copy' | 'close';
const dot = (cx: number, cy: number, r: number) => <circle cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />;
const knob = (cx: number, cy: number) => <circle cx={cx} cy={cy} r="1.3" fill="var(--background)" />;
const icons: Record<IconName, ReactNode> = {
  shell: <path d="M3 4.5l3.5 3.5L3 11.5M8 11.5h5" />,
  files: <><path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" /><path d="M9 2.5v3h3" /></>,
  chat: <path d="M4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11A1.5 1.5 0 0 1 3 9.5v-5A1.5 1.5 0 0 1 4.5 3z" />,
  reasoning: <path d="M6.2 3.2a2.2 2.2 0 0 0-2.1 2.9A2.3 2.3 0 0 0 4.5 10a2 2 0 0 0 3.5 1.8V3.5a1.8 1.8 0 0 0-1.8-.3zM9.8 3.2a2.2 2.2 0 0 1 2.1 2.9A2.3 2.3 0 0 1 11.5 10 2 2 0 0 1 8 11.8V3.5a1.8 1.8 0 0 1 1.8-.3z" />,
  codemode: <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M8.8 3.5l-1.6 9" />,
  agents: <><circle cx="4.5" cy="4" r="1.5" /><circle cx="11.5" cy="4" r="1.5" /><circle cx="8" cy="12" r="1.5" /><path d="M4.5 5.5v1.5a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2V5.5M8 9v1.5" /></>,
  media: <><rect x="2.5" y="3" width="11" height="10" rx="1.5" /><circle cx="6" cy="6.2" r="1" /><path d="M3 11.5l3-3 2.2 2.2 1.8-1.8 3 2.6" /></>,
  compaction: <><rect x="2.5" y="3" width="11" height="3" rx=".8" /><path d="M3.5 6v6.5a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V6M6.5 9h3" /></>,
  other: <><rect x="3" y="3" width="10" height="10" rx="2" /><path d="M6 8h4" /></>,
  mcp: <><circle cx="8" cy="8" r="2" /><path d="M8 2.5v3.5M8 10v3.5M2.5 8H6M10 8h3.5" /></>,
  skills: <><path d="M8 3L2 6l6 3 6-3-6-3z" /><path d="M4 7.5v3.3c0 1.2 1.8 2.2 4 2.2s4-1 4-2.2V7.5" /></>,
  agents_global: <><circle cx="8" cy="8" r="5.5" /><path d="M2.8 8h10.4M8 2.5c1.7 1.8 1.7 9.2 0 11M8 2.5c-1.7 1.8-1.7 9.2 0 11" /></>,
  agents_local: <path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-7z" />,
  cm_catalog: <><path d="M5.5 4.5h8M5.5 8h8M5.5 11.5h8" />{dot(3, 4.5, .8)}{dot(3, 8, .8)}{dot(3, 11.5, .8)}</>,
  baseline: <><path d="M3 4.5h10M3 8h10M3 11.5h10" />{knob(6, 4.5)}{knob(10.5, 8)}{knob(5, 11.5)}</>,
  unattributed: <>{dot(4, 8, 1)}{dot(8, 8, 1)}{dot(12, 8, 1)}</>,
  small: <><rect x="3" y="3" width="4" height="4" rx=".8" /><rect x="9" y="3" width="4" height="4" rx=".8" /><rect x="3" y="9" width="4" height="4" rx=".8" /><rect x="9" y="9" width="4" height="4" rx=".8" /></>,
  chevron: <path d="M6 3.5L10.5 8 6 12.5" />,
  download: <path d="M8 2.5v7.5M5 7.5L8 10.5l3-3M3 12.5h10" />,
  copy: <><rect x="5.5" y="5.5" width="7.5" height="8" rx="1.2" /><path d="M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1v.5" /></>,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
};

export function Glyph({ name, size = 13, colour }: { name: IconName; size?: number; colour?: string }) {
  return <svg className="cx-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: colour }}>{icons[name]}</svg>;
}
