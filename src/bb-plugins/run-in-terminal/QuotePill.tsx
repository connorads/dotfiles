export interface QuotePillProps {
  onQuote: (mode: 'formatted' | 'bare') => void;
}

export function QuotePill({ onQuote }: QuotePillProps) {
  return (
    <div
      role="group"
      aria-label="Quote terminal output"
      className="run-in-terminal-quote"
      onPointerDown={event => event.preventDefault()}
    >
      <button
        type="button"
        title="Quote as a code block (Ctrl+Shift+Y) · Alt-click for plain text"
        aria-keyshortcuts="Control+Shift+Y"
        onClick={event => onQuote(event.altKey ? 'bare' : 'formatted')}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2 4h5v5l-3 3m5-8h5v5l-3 3M2 4v5h5m2-5v5h5" fill="none" stroke="currentColor"
            strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        Quote
      </button>
      <button
        type="button"
        title="Quote as plain text (Ctrl+Alt+Shift+Y)"
        aria-keyshortcuts="Control+Alt+Shift+Y"
        onClick={() => onQuote('bare')}
      >
        Plain text
      </button>
    </div>
  );
}
