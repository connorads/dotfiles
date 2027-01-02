import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  definePluginApp,
  experimental_Icon as BbIcon,
  useBbNavigate,
  useRpc,
  type ExperimentalCodeFenceRendererProps,
  type ExperimentalMessageMetadataProps,
} from '@get-bb/plugin-sdk/app';
import { cleanCommands, commandsFrom, SHELL_LANGUAGES } from './commands.ts';
import type { rpcContract } from './contracts.ts';
import { reviewedPaste } from '../terminal-tweaks/guard.ts';
import { reviewPaste } from '../terminal-tweaks/review.ts';
import { QuoteOverlay, type QuoteCommandTarget } from './QuoteOverlay.tsx';
import './app.css';

type Notice = { kind: 'pending' } | { kind: 'error'; message: string };
type OpenTerminal = (options: { terminalId: string }) => Promise<boolean>;

interface Runner {
  paste: (threadId: string, text: string, openTerminal: OpenTerminal) => Promise<boolean>;
  report: (message: string) => void;
}

export default definePluginApp(app => {
  const openers = new Map<string, Set<OpenTerminal>>();
  const busyThreads = new Set<string>();
  let runner: Runner | null = null;
  let quoteTarget: QuoteCommandTarget | null = null;
  const registerQuote = (target: QuoteCommandTarget | null) => { quoteTarget = target; };

  function NoticeOverlay() {
    const rpc = useRpc<typeof rpcContract>();
    const [notice, setNotice] = useState<Notice | null>(null);

    useLayoutEffect(() => {
      const controller = new AbortController();
      const report = (message: string) => setNotice({ kind: 'error', message });
      const paste: Runner['paste'] = async (threadId, raw, openTerminal) => {
        if (busyThreads.has(threadId)) return false;
        if (!raw) {
          report('Select commands, or use a message with a shell fence.');
          return false;
        }
        busyThreads.add(threadId);
        try {
          let confirmed = false;
          const text = await reviewedPaste(raw, async (preview, signal) => {
            const accepted = await reviewPaste(preview, signal);
            confirmed = accepted;
            return accepted;
          }, controller.signal);
          if (!text || controller.signal.aborted) return false;
          setNotice({ kind: 'pending' });
          const { terminalId } = await rpc.call('paste', { threadId, text, confirmed });
          if (!await openTerminal({ terminalId })) {
            throw new Error('BB could not show the Commands terminal.');
          }
          setNotice(null);
          return true;
        } catch (cause) {
          report(cause instanceof Error ? cause.message : String(cause));
          return false;
        } finally {
          busyThreads.delete(threadId);
        }
      };
      runner = { paste, report };
      return () => {
        controller.abort();
        if (runner?.paste === paste) runner = null;
      };
    }, [rpc]);

    useEffect(() => {
      if (notice?.kind !== 'error') return;
      const timer = setTimeout(() => setNotice(null), 6000);
      return () => clearTimeout(timer);
    }, [notice]);

    return (
      <div className="run-in-terminal-notices">
        <QuoteOverlay onRegisterQuote={registerQuote} />
        {notice?.kind === 'pending' && (
          <p role="status" className="run-in-terminal-notice run-in-terminal-pending">Pasting into the Commands terminal…</p>
        )}
        {notice?.kind === 'error' && (
          <div className="run-in-terminal-notice">
            <p role="alert" className="run-in-terminal-error">{notice.message}</p>
            <button type="button" className="run-in-terminal-dismiss" aria-label="Dismiss" title="Dismiss" onClick={() => setNotice(null)}>
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        )}
      </div>
    );
  }

  /**
   * BB only opens a terminal for components inside the thread view; app overlays
   * sit outside it. This invisible message metadata lends the thread view's
   * opener to messageAction callbacks.
   */
  function TerminalOpener({ message }: ExperimentalMessageMetadataProps) {
    const navigate = useBbNavigate();
    useEffect(() => {
      const openTerminal: OpenTerminal = options => navigate.experimental_openTerminal(options);
      let threadOpeners = openers.get(message.threadId);
      if (!threadOpeners) {
        threadOpeners = new Set();
        openers.set(message.threadId, threadOpeners);
      }
      threadOpeners.add(openTerminal);
      return () => {
        threadOpeners.delete(openTerminal);
        if (threadOpeners.size === 0) openers.delete(message.threadId);
      };
    }, [navigate, message.threadId]);
    return null;
  }

  function ShellCodeFence({ code, status, message, Original }: ExperimentalCodeFenceRendererProps) {
    const navigate = useBbNavigate();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    const [state, setState] = useState<'idle' | 'pasting' | 'pasted'>('idle');

    useLayoutEffect(() => {
      const root = rootRef.current;
      if (!root) return;
      const actionsBar = root.querySelector<HTMLElement>('[data-clipboard-ignore] > div');
      if (!actionsBar) return;
      const host = document.createElement('span');
      host.className = 'run-in-terminal-fence-slot';
      actionsBar.prepend(host);
      setSlot(host);
      return () => {
        host.remove();
        setSlot(null);
      };
    }, []);

    useEffect(() => {
      if (state !== 'pasted') return;
      const timer = setTimeout(() => setState('idle'), 1500);
      return () => clearTimeout(timer);
    }, [state]);

    const cleaned = cleanCommands(code);
    const disabled = status === 'streaming' || !cleaned || state === 'pasting';

    async function handleClick() {
      if (disabled || !runner) return;
      setState('pasting');
      const ok = await runner.paste(message.threadId, cleaned, options => navigate.experimental_openTerminal(options));
      setState(ok ? 'pasted' : 'idle');
    }

    const label = status === 'streaming'
      ? 'Waiting for code block to finish'
      : state === 'pasted'
        ? 'Pasted into Commands terminal'
        : 'Run in terminal';

    const button = (
      <button
        type="button"
        className="run-in-terminal-fence-btn"
        data-state={state}
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => void handleClick()}
      >
        <BbIcon
          name={state === 'pasted' ? 'Check' : 'Terminal'}
          className="run-in-terminal-fence-icon"
          aria-hidden="true"
        />
      </button>
    );

    return (
      <div ref={rootRef} className="run-in-terminal-fence">
        <Original />
        {slot ? createPortal(button, slot) : <div className="run-in-terminal-fence-fallback">{button}</div>}
      </div>
    );
  }

  app.slots.experimental_appOverlay({ id: 'notice', component: NoticeOverlay });
  app.commands.register({
    id: 'quote-terminal-selection',
    title: 'Quote terminal selection',
    defaultShortcut: { key: 'y', control: true, shift: true },
    isAvailable: () => quoteTarget?.hasSelection() ?? false,
    run: async () => { await quoteTarget?.quote('formatted'); },
  });
  app.commands.register({
    id: 'quote-terminal-selection-bare',
    title: 'Quote terminal selection as plain text',
    defaultShortcut: { key: 'y', control: true, shift: true, alt: true },
    isAvailable: () => quoteTarget?.hasSelection() ?? false,
    run: async () => { await quoteTarget?.quote('bare'); },
  });
  app.slots.experimental_messageMetadata({ id: 'opener', placement: 'actionRow', component: TerminalOpener });
  app.slots.experimental_codeFenceRenderer({
    id: 'shell-fence',
    languages: [...SHELL_LANGUAGES],
    component: ShellCodeFence,
  });
  app.slots.messageAction({
    id: 'run-in-terminal',
    title: 'Run in terminal',
    icon: 'Terminal',
    run: async ({ threadId, message, selectedText }) => {
      const openTerminal = openers.get(threadId)?.values().next().value;
      if (runner && openTerminal) {
        await runner.paste(threadId, commandsFrom(selectedText, message.text), openTerminal);
        return;
      }
      // The terminal opens only from the thread's own view, e.g. not from a thread embedded in a panel.
      runner?.report('Open this thread to paste its commands into its terminal.');
    },
  });
});
