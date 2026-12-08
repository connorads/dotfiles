import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { UrlLink, useRpc } from '@get-bb/plugin-sdk/app';
import { ChipPopover } from '@bb-plugins/chip';
import { toast } from 'sonner';
import type {
  ConcreteExecutorChoice,
  ExecutorConnectionView,
  rpcContract,
} from '../../contracts.ts';
import type { ExecutorThreadChoice } from '../types.ts';
import { errorMessage } from './useBotsState.ts';

export interface ExecutorPickerProps {
  botId: string;
  currentChoice: ExecutorThreadChoice;
  connections: readonly ExecutorConnectionView[];
  available: boolean;
  trigger: () => HTMLElement | null;
  anchor: { right: number; bottom: number; top?: number } | null;
  instant?: boolean;
  onClose: () => void;
  onUpdated?: () => void | Promise<void>;
}

function connectionTone(conn: ExecutorConnectionView): 'ok' | 'warn' | 'danger' | 'muted' {
  if (conn.status === 'signed-out') return 'warn';
  if (conn.health.state === 'reauth' || conn.health.state === 'unreachable') return 'danger';
  if (conn.health.state === 'degraded') return 'warn';
  if (conn.health.state === 'ok') return 'ok';
  return 'muted';
}

function connectionAside(conn: ExecutorConnectionView): string {
  if (conn.status === 'signed-out') return 'Sign in';
  if (conn.health.state === 'reauth') return 'Re-auth needed';
  if (conn.health.state === 'unreachable') return 'Offline';
  if (conn.health.state === 'degraded') {
    const broken = conn.health.apps.filter(a => !a.ok).length;
    return broken > 0 ? `${broken} app issue${broken === 1 ? '' : 's'}` : 'Degraded';
  }
  const apps = conn.health.apps.length;
  if (apps > 0) return `${apps} app${apps === 1 ? '' : 's'}`;
  return conn.health.state === 'ok' ? 'Live' : 'Ready';
}

export function ExecutorPicker({
  botId,
  currentChoice,
  connections,
  available,
  trigger,
  anchor,
  instant = false,
  onClose,
  onUpdated,
}: ExecutorPickerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [inspectedId, setInspectedId] = useState<string>(() =>
    currentChoice.kind === 'connection'
      ? currentChoice.id
      : currentChoice.kind === 'off'
        ? '__off__'
        : (connections[0]?.id ?? '__off__'),
  );

  const selectedId =
    currentChoice.kind === 'connection'
      ? currentChoice.id
      : currentChoice.kind === 'off'
        ? '__off__'
        : null;

  useEffect(() => {
    const target =
      dialogRef.current?.querySelector<HTMLElement>(`[data-exec-row="${selectedId ?? '__off__'}"]`) ??
      dialogRef.current?.querySelector<HTMLElement>('[data-exec-row]');
    target?.focus({ preventScroll: true });
  }, [selectedId]);

  async function selectChoice(choice: ConcreteExecutorChoice, label: string) {
    if (savingId !== null) return;
    const key = choice.kind === 'connection' ? choice.id : '__off__';
    setSavingId(key);
    try {
      await rpc.call('setExecutor', {
        botId,
        executorChoice: choice,
        recheck: true,
      });
      await onUpdated?.();
      toast.success(
        choice.kind === 'off'
          ? 'Executor turned off - rechecking…'
          : `Switched Executor to ${label} - rechecking…`,
      );
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingId(null);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const rows = Array.from(
      dialogRef.current?.querySelectorAll<HTMLButtonElement>('[data-exec-row]') ?? [],
    );
    if (rows.length === 0) return;

    const currentIndex = rows.findIndex(el => el === document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'j') {
      event.preventDefault();
      const next = rows[(currentIndex + 1 + rows.length) % rows.length];
      next?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'k') {
      event.preventDefault();
      const prev = rows[(currentIndex - 1 + rows.length) % rows.length];
      prev?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'o') {
      event.preventDefault();
      void selectChoice({ kind: 'off' }, 'Off');
      return;
    }
    const digit = Number(event.key);
    if (digit >= 1 && digit <= 9) {
      const target = connections[digit - 1];
      if (target) {
        event.preventDefault();
        void selectChoice({ kind: 'connection', id: target.id }, target.name);
      }
    }
  }

  const inspectedConn =
    inspectedId === '__off__'
      ? null
      : (connections.find(c => c.id === inspectedId) ?? null);

  return (
    <ChipPopover
      ref={dialogRef}
      aria-label="Executor connection"
      trigger={trigger}
      anchor={anchor}
      width={360}
      instant={instant}
      className="bots-popover-dialog"
      panelClassName="bots-popover-panel"
      onKeyDown={handleKeyDown}
      onClose={onClose}
    >
      <header className="bots-popover-head">
        <span className="bots-popover-title">Executor account</span>
        <span className="bots-popover-hint">Saves instantly</span>
      </header>

      {!available ? (
        <p className="bots-popover-empty">Executor plugin is not available.</p>
      ) : (
        <div className="bots-popover-rows" role="listbox" aria-label="Executor connections">
          {connections.map((conn, index) => {
            const isSelected = selectedId === conn.id;
            const tone = connectionTone(conn);
            const busy = savingId === conn.id;
            return (
              <button
                key={conn.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                data-exec-row={conn.id}
                className="bots-popover-row"
                disabled={savingId !== null}
                onFocus={() => setInspectedId(conn.id)}
                onMouseEnter={() => setInspectedId(conn.id)}
                onClick={() => void selectChoice({ kind: 'connection', id: conn.id }, conn.name)}
              >
                <kbd className="bots-kbd">{index < 9 ? index + 1 : '·'}</kbd>
                <span className="bots-popover-row-main">
                  <span className="bots-exec-dot" data-tone={tone} aria-hidden="true" />
                  <span className="bots-popover-row-label">{conn.name}</span>
                </span>
                <span
                  className="bots-popover-row-aside"
                  data-tone={tone === 'warn' || tone === 'danger' ? tone : undefined}
                >
                  {busy ? 'Saving…' : connectionAside(conn)}
                  {isSelected && <span aria-hidden="true"> ✓</span>}
                </span>
              </button>
            );
          })}

          <div className="bots-popover-divider" role="separator" />

          <button
            type="button"
            role="option"
            aria-selected={selectedId === '__off__'}
            data-exec-row="__off__"
            className="bots-popover-row"
            disabled={savingId !== null}
            onFocus={() => setInspectedId('__off__')}
            onMouseEnter={() => setInspectedId('__off__')}
            onClick={() => void selectChoice({ kind: 'off' }, 'Off')}
          >
            <kbd className="bots-kbd">o</kbd>
            <span className="bots-popover-row-main">
              <span className="bots-popover-row-label">Off</span>
            </span>
            <span className="bots-popover-row-aside">
              {savingId === '__off__' ? 'Saving…' : 'No Executor tools'}
              {selectedId === '__off__' && <span aria-hidden="true"> ✓</span>}
            </span>
          </button>
        </div>
      )}

      {available && (
        <div className="bots-popover-tray">
          {inspectedConn ? (
            <>
              <div className="bots-popover-tray-head">
                <span className="bots-popover-host">{inspectedConn.host || inspectedConn.url}</span>
                {inspectedConn.webUrl && (
                  <UrlLink className="bots-inline-link" href={inspectedConn.webUrl}>
                    Open Executor ↗
                  </UrlLink>
                )}
              </div>
              {inspectedConn.health.apps.length > 0 ? (
                <p className="bots-app-list">
                  {inspectedConn.health.apps.map((app, idx) => (
                    <Fragment key={`${app.app}:${app.account ?? ''}`}>
                      {idx > 0 && <span className="bots-sep" aria-hidden="true"> · </span>}
                      <span
                        className="bots-app-item"
                        data-ok={app.ok ? 'true' : 'false'}
                        title={app.reason ?? app.account ?? app.app}
                      >
                        {app.app}
                      </span>
                    </Fragment>
                  ))}
                </p>
              ) : (
                <p className="bots-popover-copy">
                  {inspectedConn.health.message ?? 'Connected apps appear here after health check.'}
                </p>
              )}
            </>
          ) : (
            <p className="bots-popover-copy">
              No Executor tools will be exposed to this bot.
            </p>
          )}
        </div>
      )}
    </ChipPopover>
  );
}
