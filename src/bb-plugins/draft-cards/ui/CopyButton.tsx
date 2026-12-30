import { useEffect, useRef, useState } from 'react';
import { experimental_copyToClipboard } from '@get-bb/plugin-sdk/app';
import type { ClipboardPayload } from '../src/types.ts';
import { CheckIcon, CopyIcon, WarningIcon } from './icons.tsx';

type CopyFeedbackState = 'idle' | 'copied' | 'error';

interface CopyButtonProps {
  readonly label: string;
  readonly getPayload: () => ClipboardPayload;
  readonly disabled?: boolean;
  readonly variant?: 'primary' | 'field';
  readonly ariaLabel?: string;
  readonly onAnnounce?: (message: string) => void;
}

const COPIED_DURATION_MS = 1600;
const ERROR_DURATION_MS = 2400;

export function CopyButton({
  label,
  getPayload,
  disabled = false,
  variant = 'primary',
  ariaLabel,
  onAnnounce,
}: CopyButtonProps) {
  const [state, setState] = useState<CopyFeedbackState>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const accessibleName = ariaLabel ?? label;

  async function handleClick() {
    if (disabled) return;
    // A live region stays silent when its text is unchanged, so clear it before each result.
    onAnnounce?.('');
    const payload = getPayload();
    if (payload.text.length === 0) return;

    let ok = false;
    try {
      ok = await experimental_copyToClipboard(payload);
    } catch {
      ok = false;
    }

    if (!mountedRef.current) return;

    const nextState: CopyFeedbackState = ok ? 'copied' : 'error';
    setState(nextState);
    onAnnounce?.(`${accessibleName}: ${ok ? 'Copied' : 'Copy failed'}`);

    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current) {
        setState('idle');
      }
    }, ok ? COPIED_DURATION_MS : ERROR_DURATION_MS);
  }

  const isField = variant === 'field';
  const baseClass = isField ? 'dc-field-copy' : 'dc-copy-btn';
  const stateClass = state === 'copied' ? 'dc-is-copied' : state === 'error' ? 'dc-is-error' : '';
  const classes = stateClass ? `${baseClass} ${stateClass}` : baseClass;
  const iconSize = isField ? 14 : 12;

  return (
    <button
      type="button"
      className={classes}
      onClick={() => {
        void handleClick();
      }}
      disabled={disabled}
      aria-label={accessibleName}
      title={isField ? accessibleName : undefined}
      data-copy-state={state}
    >
      <span
        className="dc-copy-layer"
        data-active={state === 'idle' ? 'true' : 'false'}
        aria-hidden={state !== 'idle'}
      >
        <CopyIcon size={iconSize} />
        {isField ? null : <span>{label}</span>}
      </span>
      <span
        className="dc-copy-layer"
        data-active={state === 'copied' ? 'true' : 'false'}
        aria-hidden={state !== 'copied'}
      >
        <CheckIcon size={iconSize} />
        {isField ? null : <span>Copied</span>}
      </span>
      <span
        className="dc-copy-layer"
        data-active={state === 'error' ? 'true' : 'false'}
        aria-hidden={state !== 'error'}
      >
        {isField ? <WarningIcon size={iconSize} /> : <span>Copy failed</span>}
      </span>
    </button>
  );
}
