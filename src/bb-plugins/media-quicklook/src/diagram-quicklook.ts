/** Finds Mermaid diagrams BB has drawn, follows them through a streaming reply, and copies their live SVG. */
import type { Size } from './lightbox-machine.ts';

export const diagramSelector = '[role="img"][aria-label="Mermaid diagram"]';
/** BB shows the source while a diagram is unfinished or broken. */
const sourceSelector = 'pre code.language-mermaid';

export type DiagramFrame<Svg> = { readonly kind: 'rendered'; readonly svg: Svg } | { readonly kind: 'failed' } | { readonly kind: 'gone' };
export interface DiagramState<Svg> {
  readonly lastGood: Svg | null;
  /** Why the picture is older than the source. Null when it is current. */
  readonly held: 'failed' | 'gone' | null;
}
export const emptyDiagram = <Svg>(): DiagramState<Svg> => ({ lastGood: null, held: null });

export function retainDiagram<Svg>(state: DiagramState<Svg>, frame: DiagramFrame<Svg>): DiagramState<Svg> {
  if (frame.kind !== 'rendered') return state.held === frame.kind ? state : { lastGood: state.lastGood, held: frame.kind };
  return state.held === null && state.lastGood === frame.svg ? state : { lastGood: frame.svg, held: null };
}

/** `total` guards the match: a message that shows fewer diagrams may be missing an earlier one. */
export function readDiagram(host: Element, ordinal: number, total: number): DiagramFrame<SVGSVGElement> {
  const blocks = [...host.querySelectorAll(`${diagramSelector}, ${sourceSelector}`)];
  const block = blocks.length >= total ? blocks[ordinal] : undefined;
  if (!block) return { kind: 'gone' };
  const svg = block.matches(diagramSelector) ? block.querySelector('svg') : null;
  return svg ? { kind: 'rendered', svg } : { kind: 'failed' };
}

export function watchDiagram(host: Element, ordinal: number, total: number, onChange: (state: DiagramState<SVGSVGElement>) => void): () => void {
  let state = emptyDiagram<SVGSVGElement>();
  const read = () => {
    const next = retainDiagram(state, readDiagram(host, ordinal, total));
    if (next === state) return;
    state = next;
    onChange(state);
  };
  const observer = new MutationObserver(read);
  observer.observe(host, { childList: true, subtree: true });
  read();
  return () => observer.disconnect();
}

let copies = 0;

/** Mermaid scopes its styles and arrowheads to the root ID, and two elements must not share one. */
export function copyDiagram(svg: SVGSVGElement): SVGSVGElement {
  const copy = document.importNode(svg, true);
  // The original is hidden while its copy shows.
  copy.removeAttribute('data-mq-away');
  const from = svg.id;
  if (from === '') return copy;
  const to = `mq-diagram-${++copies}`;
  for (const element of [copy, ...copy.querySelectorAll('*')]) {
    for (const { name, value } of Array.from(element.attributes)) {
      if (value.includes(from)) element.setAttribute(name, value.replaceAll(from, to));
    }
    if (element.localName === 'style') element.textContent = (element.textContent ?? '').replaceAll(from, to);
  }
  return copy;
}

export function naturalSize(svg: SVGSVGElement): Size {
  const [, , width = 0, height = 0] = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  if (width > 0 && height > 0) return { width, height };
  const box = svg.getBoundingClientRect();
  return { width: box.width || 1, height: box.height || 1 };
}

const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const interactive = 'a[href], button, summary, video, audio, iframe, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="checkbox"], [role="switch"]';

/** BB's message box, without the editors of the queued messages above it. */
function isComposer(field: Element): boolean {
  return field.closest('[data-app-composer]') !== null && field.closest('[data-queued-message-inline-editor]') === null;
}

/** Space opens Quick Look only when no text, control or dialog wants it. An empty composer does not. */
export function canQuickLook(event: KeyboardEvent): boolean {
  if (event.key !== ' ' || event.defaultPrevented || event.repeat || event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  if (document.querySelector('[aria-modal="true"]')) return false;
  const target = event.target instanceof Element ? event.target : null;
  const field = target?.closest(editable);
  if (!field) return !target?.closest(interactive);
  if (!isComposer(field) || field instanceof HTMLInputElement || field instanceof HTMLSelectElement) return false;
  if (field instanceof HTMLTextAreaElement) return field.value === '';
  return (field.textContent ?? '').trim() === '' && !field.querySelector('img, [contenteditable="false"]');
}
