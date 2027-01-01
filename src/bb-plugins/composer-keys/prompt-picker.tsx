import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { step } from './prompt-list.ts';

export interface PickerRow { id: string; main: ReactNode; detail?: ReactNode; action?: ReactNode }

interface PromptPickerProps {
  label: string;
  query: string;
  onQuery: (query: string) => void;
  rows: readonly PickerRow[];
  active: string | null;
  onActive: (id: string) => void;
  onChoose: (id: string) => void;
  onClose: () => void;
  // Shown in place of the rows when there are none.
  empty: string;
  error: string | null;
  // Set when the list itself failed to load. Enter then tries again.
  onRetry?: (() => void) | undefined;
  onKey?: (event: KeyboardEvent) => void;
  more?: ReactNode;
  // Moving down from the last row.
  onEnd?: () => void;
  footer: string;
  root?: RefObject<HTMLDivElement | null>;
}

const PAGE = 10;
const MOVES: Partial<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1, PageUp: -PAGE, PageDown: PAGE };

// A search field over a list of prompts. Focus stays in the field while the arrows move the active row.
export function PromptPicker(props: PromptPickerProps) {
  const { label, query, onQuery, rows, active, onActive, onChoose, onClose, empty, error, onRetry, onKey, onEnd, more, footer, root } = props;
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  // Options and their buttons are separate columns that share rows, because a listbox may only hold options.
  const span = { gridRow: `1 / span ${rows.length}` };
  const optionId = (id: string) => `${listId}-${id}`;

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const keydown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    onKey?.(event);
    if (event.defaultPrevented) return;
    const modified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
    const onButton = event.target instanceof HTMLElement && event.target.closest('button') !== null;
    const move = MOVES[event.key];
    if (event.key === 'Enter') {
      // Keeps the composer around the popup from sending. A focused button still gets its click.
      event.stopPropagation();
      if (onButton) return;
      if (!modified && onRetry) onRetry();
      else if (!modified && active !== null) onChoose(active);
    } else if (modified) return;
    else if (event.key === 'Escape') onClose();
    else if (move !== undefined && !onButton) {
      const next = step(rows.map(row => row.id), active, move);
      if (next !== null && next !== active) onActive(next);
      else if (move > 0) onEnd?.();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return <div className="ck-popup" ref={root} onKeyDown={keydown}>
    <input type="text" role="combobox" aria-expanded={rows.length > 0} aria-autocomplete="list" aria-controls={rows.length > 0 ? listId : undefined} aria-label={`Search ${label.toLowerCase()}`}
      aria-activedescendant={active === null ? undefined : optionId(active)} placeholder={`Search ${label.toLowerCase()}`}
      autoComplete="off" spellCheck={false} value={query} onChange={event => { onQuery(event.target.value); }} />
    <div className="ck-rows" ref={list}>
      {rows.length > 0 && <div className="ck-grid">
        <div id={listId} role="listbox" aria-label={label} style={span}>
          {rows.map(row => <div key={row.id} id={optionId(row.id)} role="option" aria-selected={row.id === active}
            onMouseMove={() => { if (row.id !== active) onActive(row.id); }} onClick={() => { onChoose(row.id); }}>
            <span className="ck-text">{row.main}</span>
            {row.detail !== undefined && <span className="ck-detail">{row.detail}</span>}
          </div>)}
        </div>
        {rows.some(row => row.action) && <div role="group" aria-label={`${label} actions`} style={span}>
          {rows.map(row => <div key={row.id} className={row.id === active ? 'ck-active' : undefined}>{row.action}</div>)}
        </div>}
      </div>}
      {rows.length === 0 && !error && <p className="ck-none">{empty}</p>}
      {more}
    </div>
    {error && <p className="ck-error" role="alert">{error}</p>}
    {onRetry && <div className="ck-actions"><button type="button" onClick={onRetry}>Try again</button></div>}
    <footer>{onRetry ? 'Enter try again · Esc close' : footer}</footer>
  </div>;
}
