/** A made-up thread for the preview: four turns with captures, clips, diagrams and a page. */
import { indexTurns, type LeafRow, type MediaItem, type MediaTurn } from './media-index.ts';
import { hoverClip, sheetClip } from './preview-clips.ts';

const mono = 'ui-monospace,Menlo,monospace';
const picture = (width: number, height: number, body: string) => `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Inter,system-ui,sans-serif">${body}</svg>`)}`;
const box = ([x, y, width, height]: [number, number, number, number], fill: string, stroke = 'none') => `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="8" fill="${fill}" stroke="${stroke}"/>`;
const text = ([x, y, size]: [number, number, number], fill: string, value: string, extra = '') => `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" ${extra}>${value}</text>`;

function desktop(isDark: boolean): string {
  const [page, side, card, edge, ink, quiet] = isDark ? ['#141414', '#1b1b1b', '#1f1f1f', '#2e2e2e', '#dadada', '#8a8a8a'] : ['#ffffff', '#f6f6f6', '#fafafa', '#dedede', '#333333', '#757575'];
  const bars = isDark ? ['#1f4c72', '#155c43', '#155c43', '#6b2326'] : ['#a9d3f5', '#b5e6cf', '#f3c1c4', '#c4dcf8'];
  return picture(1440, 900, `<rect width="1440" height="900" fill="${page}"/>${box([0, 0, 250, 900], side)}${box([1110, 0, 330, 900], side)}
    ${[0, 1, 2, 3].map(i => box([24, 70 + i * 46, 202, 30], i === 0 ? edge : side)).join('')}${text([38, 90, 14], ink, 'media-quicklook')}
    ${box([300, 70, 760, 100], card, edge)}${text([324, 112, 20], ink, isDark ? 'Media bento, dark theme' : 'Media bento, light theme', 'font-weight="600"')}${text([324, 142, 15], quiet, 'Four turns, six captures, two clips')}
    ${box([300, 200, 440, 300], card, edge)}${bars.map((bar, i) => `<rect x="324" y="${240 + i * 38}" width="${360 - i * 52}" height="16" rx="4" fill="${bar}"/>`).join('')}
    ${box([766, 200, 294, 140], card, edge)}${box([766, 360, 294, 140], card, edge)}${text([1136, 92, 18], ink, 'Media by turn', 'font-weight="600"')}
    ${[0, 1, 2, 3].map(i => `${box([1136, 124 + i * 62, 278, 48], page, edge)}${text([1152, 154 + i * 62, 14], quiet, `capture-${i + 1}.png`, `font-family="${mono}"`)}`).join('')}`);
}

const mobile = picture(390, 844, `<rect width="390" height="844" fill="#141414"/>${text([20, 42, 17], '#dadada', 'media-quicklook', 'font-weight="600"')}
  ${box([16, 66, 358, 210], '#1f1f1f', '#2e2e2e')}${box([32, 92, 160, 160], '#121212')}${box([202, 92, 156, 75], '#2a2a2a')}${box([202, 177, 156, 75], '#2a2a2a')}
  ${box([16, 300, 358, 520], '#1b1b1b', '#2e2e2e')}${text([36, 340, 17], '#dadada', 'Media by turn', 'font-weight="600"')}
  ${[0, 1, 2, 3, 4].map(i => `${box([36, 366 + i * 78, 318, 62], i === 0 ? '#222a33' : '#232323', i === 0 ? '#6ea3e0' : '#2e2e2e')}${text([54, 402 + i * 78, 14], '#c4c4c4', `capture-${i + 1}.png`, `font-family="${mono}"`)}`).join('')}`);

const diffLines: [string, string][] = [
  [' ', 'export function borrowVideo(video, stage) {'], ['-', '  const copy = video.cloneNode(true); // starts again at 0:00'], ['-', '  stage.append(copy);'],
  ['+', '  const holder = holdPlace(video);'], ['+', '  stage.moveBefore(video, null); // keeps playing'], ['+', '  return { giveBack: () => swap(holder, video) };'], [' ', '}'],
  [' ', ''], [' ', 'const reach = (space + size) / 2 - Math.min(64, size);'], ['+', 'return clamp(offset, -reach, reach);'],
];
const diff = picture(1280, 720, `<rect width="1280" height="720" fill="#0a0a0a"/>${text([32, 40, 20], '#fafafa', 'src/video-loan.ts', `font-family="${mono}"`)}
  ${diffLines.map(([sign, line], i) => `<rect y="${72 + i * 46}" width="1280" height="46" fill="${sign === '+' ? '#0d2a20' : sign === '-' ? '#2e1214' : 'none'}"/>
    ${text([32, 102 + i * 46, 21], sign === '+' ? '#4cc38a' : sign === '-' ? '#ff7b80' : '#666', sign === ' ' ? String(42 + i) : sign, `font-family="${mono}"`)}${text([92, 102 + i * 46, 21], '#e6e6e6', line, `font-family="${mono}" xml:space="preserve"`)}`).join('')}`);

const chips = picture(1440, 616, `<rect width="1440" height="616" fill="#141414"/>${text([60, 90, 28], '#dadada', 'Header chips', 'font-weight="600"')}
  ${['Media 11', 'main · 3', 'Tasks 4', 'Cost'].map((name, i) => `${box([60 + i * 330, 150, 290, 84], '#1f1f1f', '#3a3a3a')}${text([92 + i * 330, 201, 26], '#dadada', name)}${box([60 + i * 330, 300, 290, 84], '#2a2a2a', '#6ea3e0')}${text([92 + i * 330, 351, 26], '#ffffff', name)}`).join('')}
  ${text([60, 460, 20], '#8a8a8a', 'Rest, then hover and open')}`);

const contrast = picture(1200, 900, `<rect width="600" height="900" fill="#141414"/><rect x="600" width="600" height="900" fill="#ffffff"/>
  ${[0, 600].map(x => ['Body', 'Quiet', 'Subtle', 'Accent'].map((name, i) => text([x + 60, 180 + i * 170, 54], (x ? ['#333', '#595959', '#6b6b6b', '#2f6aa8'] : ['#d0d0d0', '#b9b9b9', '#9c9c9c', '#8ab4e0'])[i] ?? '#888', `${name} text`)).join('')).join('')}`);

const sources: Record<string, string> = {
  'desktop-dark-thread.png': desktop(true), 'desktop-light-thread.png': desktop(false), 'mobile-390-drawer.png': mobile, 'diff-dark.png': diff,
  'header-chip-spec.png': chips, 'contrast-matrix.png': contrast, 'bento-hover-walkthrough.webm': hoverClip, 'mobile-sheet-scrub.webm': sheetClip,
};

export const flowSource = 'flowchart LR\n  accTitle: Media flow\n  Rows[Timeline rows] --> Index[Turn index]\n  Index --> Bento[Media bento]\n  Index --> Panel[Media panel]';
export const handoffSource = 'sequenceDiagram\n  accTitle: Video handoff\n  Tile->>Lightbox: borrow\n  Lightbox->>Tile: give back';
export const brokenSource = `${handoffSource.replace(/\n.*$/, '')}\n  Lightbox--x`;

const budget = `<h2 style="margin:0 0 4px;font-size:18px">Token budget</h2><p style="margin:0 0 20px;color:var(--muted-foreground)">Drag to share 200k tokens between code and media.</p>
<label>Code <input id="share" type="range" min="0" max="100" value="62" style="width:60%;accent-color:var(--ring)"></label> <output id="out">124k / 76k</output>
<div style="display:flex;height:28px;margin-top:20px;border-radius:6px;overflow:hidden;background:var(--muted)"><div id="bar" style="width:62%;background:var(--ring)"></div></div>
<script>share.oninput=()=>{bar.style.width=share.value+'%';out.value=share.value*2+'k / '+(200-share.value*2)+'k'}</script>`;

const root = '/work/demo';
export const previewThread = 'thr_preview';
const minute = 60_000;
const began = Date.UTC(2026, 0, 12, 14, 2);
const id = (seq: number) => `${previewThread}:${seq}`;
const base = (seq: number, turn: number) => ({ id: id(seq), turnId: `turn-${turn}`, startedAt: began + turn * 3 * minute, sourceSeqStart: seq });
const prompt = (seq: number, turn: number, value: string): LeafRow => ({ ...base(seq, turn), kind: 'conversation', role: 'user', messageSeq: seq, text: value, attachments: null, turnRequest: { kind: 'message' } });
const view = (seq: number, turn: number, name: string): LeafRow => ({ ...base(seq, turn), kind: 'work', workKind: 'image-view', status: 'completed', path: `${root}/${name}` });
const reply = (seq: number, turn: number, value: string): LeafRow => ({ ...base(seq, turn), kind: 'conversation', role: 'assistant', messageSeq: seq, text: value, attachments: null });

export const previewReplies = [id(9), id(19), id(29), id(39)] as const;
const rows: LeafRow[] = [
  prompt(1, 1, 'Capture both themes and the mobile sheet'),
  view(2, 1, 'desktop-dark-thread.png'), view(3, 1, 'desktop-light-thread.png'), view(4, 1, 'mobile-390-drawer.png'),
  view(5, 1, 'desktop-dark-thread.png'), view(6, 1, 'diff-dark.png'), view(7, 1, 'mobile-390-drawer.png'),
  reply(9, 1, 'Captured both themes.'),
  prompt(11, 2, 'Record the hover preview'), view(12, 2, 'header-chip-spec.png'),
  reply(19, 2, `Recorded [the walkthrough](${root}/bento-hover-walkthrough.webm).\n\n\`\`\`mermaid\n${flowSource}\n\`\`\``),
  prompt(21, 3, 'Check contrast and the token budget'),
  reply(29, 3, `![Contrast](${root}/contrast-matrix.png)\n\n[Mobile sheet](${root}/mobile-sheet-scrub.webm)\n\n\`\`\`inline-vis title="Token budget"\n${budget}\n\`\`\``),
  prompt(31, 4, 'Draw the handoff'),
  reply(39, 4, `\`\`\`mermaid\n${handoffSource}\n\`\`\``),
];

/** The real index reads the rows. Only the files come from this module instead of BB. */
const withFile = (item: MediaItem): MediaItem => ('src' in item ? { ...item, src: sources[item.name] ?? item.src } : item);
export const previewTurns: readonly MediaTurn[] = indexTurns(rows, { threadId: previewThread, projectId: null, environmentId: null, root }, 'complete')
  .map(turn => ({ ...turn, items: turn.items.map(withFile) }));
export const contrastImage = contrast;

const Node = ({ x, y, width, label, accent }: { x: number; y: number; width: number; label: string; accent?: boolean }) => <g>
  <rect x={x} y={y} width={width} height={52} rx={8} fill="var(--background)" stroke={accent ? 'var(--timeline-accent)' : 'var(--input)'} strokeWidth={1.3} />
  <text x={x + width / 2} y={y + 31} textAnchor="middle" fill="var(--foreground)" fontSize={13} fontFamily="var(--font-sans)">{label}</text>
</g>;

/** Drawings in the shape Mermaid gives them: styles and arrowheads refer to the root ID. */
export function FlowDrawing() {
  return <svg id="bb-mermaid-flow" viewBox="0 0 700 216" width="100%" style={{ maxWidth: 700 }}>
    <style>{'#bb-mermaid-flow .edge{fill:none;stroke:var(--muted-foreground);stroke-width:1.5}'}</style>
    <defs><marker id="bb-mermaid-flow_end" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 1 9 5 0 9z" fill="var(--muted-foreground)" /></marker></defs>
    <path className="edge" d="M170 108h64" markerEnd="url(#bb-mermaid-flow_end)" />
    <path className="edge" d="M390 108h40V60h60" markerEnd="url(#bb-mermaid-flow_end)" />
    <path className="edge" d="M390 108h40v48h60" markerEnd="url(#bb-mermaid-flow_end)" />
    <Node x={20} y={82} width={150} label="Timeline rows" /><Node x={236} y={82} width={154} label="Turn index" accent />
    <Node x={492} y={34} width={180} label="Media bento" /><Node x={492} y={130} width={180} label="Media panel" />
  </svg>;
}

export function HandoffDrawing() {
  const lines: [number, number, number, string][] = [[70, 130, 370, 'borrow the playing video'], [110, 370, 610, 'zoom, pan, seek'], [150, 370, 130, 'give the same element back']];
  return <svg id="bb-mermaid-handoff" viewBox="0 0 740 200" width="100%" style={{ maxWidth: 740 }}>
    <style>{'#bb-mermaid-handoff .line{stroke:var(--muted-foreground);stroke-width:1.4}'}</style>
    <defs><marker id="bb-mermaid-handoff_end" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 1 9 5 0 9z" fill="var(--muted-foreground)" /></marker></defs>
    {['Tile', 'Lightbox', 'Zoom'].map((name, i) => <g key={name}>
      <path d={`M${130 + i * 240} 40v148`} stroke="var(--input)" strokeDasharray="4 4" />
      <rect x={60 + i * 240} y={8} width={140} height={34} rx={8} fill="var(--background)" stroke={i === 1 ? 'var(--timeline-accent)' : 'var(--input)'} />
      <text x={130 + i * 240} y={30} textAnchor="middle" fill="var(--foreground)" fontSize={13} fontFamily="var(--font-sans)">{name}</text>
    </g>)}
    {lines.map(([y, from, to, label]) => <g key={y}>
      <path className="line" d={`M${from} ${y + 6}H${to}`} markerEnd="url(#bb-mermaid-handoff_end)" />
      <text x={(from + to) / 2} y={y - 2} textAnchor="middle" fill="var(--muted-foreground)" fontSize={11} fontFamily="var(--font-mono)">{label}</text>
    </g>)}
  </svg>;
}
