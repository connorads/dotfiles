import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { measureTops } from './drawn-rows.ts';
import type { RowLayout } from './src/hunks.ts';
import { projectOverview, type FileBox, type Overview } from './src/overview.ts';

const noRows: RowLayout = { rows: [], runs: [] };
const empty: Overview = projectOverview([], 0);

/** Where the file cards and their diffs sit in the scroll, read from the page. */
function readBoxes(scroll: HTMLElement, layouts: ReadonlyMap<string, RowLayout>, wrap: boolean): FileBox[] {
  return Array.from(scroll.querySelectorAll<HTMLElement>('.dv-file'), (section): FileBox => {
    const path = section.dataset.path ?? '', top = section.offsetTop;
    const header = section.querySelector<HTMLElement>('.dv-file-header');
    const diff = section.querySelector<HTMLElement>('.dv-diff');
    const rows = layouts.get(path);
    return { path, top, bodyTop: diff?.offsetTop ?? top + (header?.offsetHeight ?? 0), bodyHeight: rows && diff ? diff.offsetHeight : 0, rows: rows ?? noRows,
      tops: wrap && rows && diff ? measureTops(diff, rows) : undefined };
  });
}

const sameTops = (a: FileBox['tops'], b: FileBox['tops']) => a === b || (a?.length === b?.length && a?.every((top, i) => top === b?.[i]) === true);
const same = (a: Overview, boxes: readonly FileBox[], contentHeight: number) =>
  a.contentHeight === contentHeight && a.boxes.length === boxes.length && a.boxes.every((box, i) => {
    const next = boxes[i]!;
    return box.path === next.path && box.top === next.top && box.bodyTop === next.bodyTop && box.bodyHeight === next.bodyHeight && box.rows === next.rows && sameTops(box.tops, next.tops);
  });

/**
 * The overview of what the scroll shows now. It is measured again when the content or the panel
 * changes size, because diffs draw late. `onMeasured` runs after each measurement.
 */
export function useOverview(options: {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  layouts: ReadonlyMap<string, RowLayout>;
  wrap: boolean;
  onMeasured: () => void;
}): {
  overview: Overview;
  /** The latest overview, for code that runs outside a render. */
  overviewRef: RefObject<Overview>;
  /** Whether the diffs are taller than the panel. */
  overflows: boolean;
} {
  const { scrollRef, contentRef, layouts, wrap, onMeasured } = options;
  const [overview, setOverview] = useState(empty);
  const [overflows, setOverflows] = useState(false);
  const overviewRef = useRef(empty);
  const measured = useRef(onMeasured);
  measured.current = onMeasured;
  const measure = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const boxes = readBoxes(scroll, layouts, wrap);
    // Everything that scrolls, the space past the last file included, so that the rail's marks and its lens share one scale.
    const contentHeight = scroll.scrollHeight;
    if (!same(overviewRef.current, boxes, contentHeight)) {
      overviewRef.current = projectOverview(boxes, contentHeight);
      setOverview(overviewRef.current);
    }
    const files = scroll.querySelector<HTMLElement>('.dv-files');
    setOverflows(files !== null && files.offsetTop + files.offsetHeight > scroll.clientHeight);
    measured.current();
  }, [scrollRef, layouts, wrap]);
  useLayoutEffect(measure, [measure]);
  useEffect(() => {
    let frame = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); });
    if (contentRef.current) observer.observe(contentRef.current);
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [measure, contentRef, scrollRef]);
  return { overview, overviewRef, overflows };
}
