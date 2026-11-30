import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  definePluginApp,
  experimental_FilePreview as FilePreview,
  useBbNavigate,
  useRpc,
  useSdk,
  type ExperimentalLiveFileTarget,
  type PluginFileOpenerProps,
} from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contracts.ts';
import {
  parseLocalFileHref,
  resolveMissingLocalLink,
  type FallbackMatch,
  type ParsedFileHref,
} from './src/file-links/fallback.ts';
import { buildObsidianUri } from './src/ui/colors.ts';
import { NoteView } from './src/ui/NoteView.tsx';
import { QuickSwitcherOverlay } from './src/ui/QuickSwitcher.tsx';
import {
  getStoreSnapshot,
  registerSurfaceFileOpener,
  setQuickSwitcherOpen,
} from './src/ui/store.ts';
import { VaultPage, VaultSidebar } from './src/ui/VaultPage.tsx';
import './app.css';

interface VaultContextResult {
  hostId: string | null;
  workspaceRoot: string | null;
  documentPath: string | null;
  vaultRoot: string | null;
  vaultName: string | null;
  relPath: string | null;
  isLocalHost: boolean;
}

type FallbackState =
  | { kind: 'idle' }
  | { kind: 'finding' }
  | { kind: 'message'; text: string }
  | {
      kind: 'choices';
      matches: FallbackMatch[];
      location: ParsedFileHref['location'];
      hostId: string;
    };

function buildLiveTarget(
  props: PluginFileOpenerProps,
  resolvedHostId: string | null,
): ExperimentalLiveFileTarget | null {
  if (props.source.kind === 'workspace' && props.source.environmentId) {
    return { kind: 'workspace', environmentId: props.source.environmentId, path: props.path };
  }
  if (props.source.kind === 'host') {
    const hostId = props.source.experimental_hostId ?? resolvedHostId;
    if (!hostId) return null;
    return { kind: 'host', hostId, path: props.path };
  }
  if (props.source.kind === 'thread-storage' && props.source.threadId) {
    return { kind: 'thread-storage', threadId: props.source.threadId, path: props.path };
  }
  return null;
}

function OriginalWithFileLinks({ path, source, Original }: PluginFileOpenerProps) {
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [state, setState] = useState<FallbackState>({ kind: 'idle' });
  const requestRef = useRef<AbortController | null>(null);
  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);
  useEffect(() => {
    if (state.kind === 'choices') dialogRef.current?.showModal();
  }, [state]);

  function dismiss() {
    requestRef.current?.abort();
    requestRef.current = null;
    dialogRef.current?.close();
    setState({ kind: 'idle' });
    anchorRef.current?.focus();
  }

  function open(match: FallbackMatch, hostId: string, location: ParsedFileHref['location']) {
    dialogRef.current?.close();
    const opened = navigate.experimental_openFilePreview({
      target: { kind: 'host', hostId, path: match.path },
      location,
    });
    setState(opened ? { kind: 'idle' } : { kind: 'message', text: 'This view could not open the file.' });
    if (!opened) anchorRef.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || (state.kind !== 'finding' && state.kind !== 'message')) return;
    event.preventDefault();
    dismiss();
  }

  async function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (!source.environmentId || source.kind === 'thread-storage') return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const clicked = target.closest('a');
    if (!(clicked instanceof HTMLAnchorElement) || clicked.hasAttribute('download')) return;
    const href = clicked.getAttribute('href');
    const link = href ? parseLocalFileHref(href) : null;
    if (!link) return;

    event.preventDefault();
    event.stopPropagation();
    if (requestRef.current && anchorRef.current === clicked) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    anchorRef.current = clicked;
    clicked.focus({ preventScroll: true });
    setState({ kind: 'finding' });

    try {
      const result = await resolveMissingLocalLink({
        sdk,
        source,
        documentRelOrAbsPath: path,
        link,
        checkExists: async (hostId, candidatePath) => {
          const res = await rpc.call('pathExists', { hostId, path: candidatePath });
          return res.exists;
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!result) {
        setState({ kind: 'message', text: 'File lookup needs a project workspace.' });
        return;
      }
      switch (result.resolution.kind) {
        case 'found':
          open(result.resolution.match, result.hostId, result.resolution.location);
          break;
        case 'choices':
          setState({
            kind: 'choices',
            matches: result.resolution.matches,
            location: result.resolution.location,
            hostId: result.hostId,
          });
          break;
        case 'missing':
          setState({ kind: 'message', text: 'File not found in this workspace or its project captures.' });
          break;
        case 'error':
          setState({
            kind: 'message',
            text:
              result.resolution.reason === 'incomplete'
                ? 'Search is incomplete. No file was opened.'
                : 'Could not check the file. Try again when the workspace is available.',
          });
          break;
        case 'cancelled':
          break;
      }
    } catch {
      if (!controller.signal.aborted) {
        setState({ kind: 'message', text: 'Could not check the file. Try again when the workspace is available.' });
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
    }
  }

  return (
    <div className="obs-fallback-wrap" onClickCapture={onClickCapture} onKeyDown={onKeyDown}>
      {(state.kind === 'finding' || state.kind === 'message') && (
        <div className="obs-status-banner obs-fallback-status">
          <span role="status">{state.kind === 'finding' ? 'Finding file…' : state.text}</span>
          <button type="button" className="obs-mini-btn" onClick={dismiss}>
            {state.kind === 'finding' ? 'Cancel' : 'Dismiss'}
          </button>
        </div>
      )}
      <div className="obs-fallback-original">
        <Original />
      </div>
      {state.kind === 'choices' && (
        <dialog
          ref={dialogRef}
          className="obs-dialog"
          aria-label="Choose matching file"
          onCancel={(event) => {
            event.preventDefault();
            dismiss();
          }}
        >
          <div className="obs-dialog-header">
            <strong>Choose matching file</strong>
            <button type="button" className="obs-mini-btn" onClick={dismiss}>
              Cancel
            </button>
          </div>
          <div className="obs-dialog-list">
            {state.matches.map((match) => (
              <button
                key={match.path}
                type="button"
                className="obs-dialog-item"
                onClick={() => open(match, state.hostId, state.location)}
              >
                <span className="obs-dialog-item-title">{match.label}</span>
              </button>
            ))}
          </div>
        </dialog>
      )}
    </div>
  );
}

function ObsidianFileOpenerInner(props: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [ctx, setCtx] = useState<VaultContextResult | null>(null);

  useEffect(
    () =>
      registerSurfaceFileOpener((target) =>
        navigate.experimental_openFilePreview({ target, location: null }),
      ),
    [navigate],
  );

  useEffect(() => {
    let active = true;
    void rpc
      .call('resolveVaultContext', {
        source: {
          kind: props.source.kind,
          threadId: props.source.threadId ?? null,
          environmentId: props.source.environmentId ?? null,
          projectId: props.source.projectId ?? null,
          ...(props.source.experimental_hostId
            ? { experimental_hostId: props.source.experimental_hostId }
            : {}),
        },
        path: props.path,
      })
      .then((result) => {
        if (active) setCtx(result);
      })
      .catch(() => {
        if (active) {
          setCtx({
            hostId: null,
            workspaceRoot: null,
            documentPath: null,
            vaultRoot: null,
            vaultName: null,
            relPath: null,
            isLocalHost: false,
          });
        }
      });
    return () => {
      active = false;
    };
  }, [
    rpc,
    props.path,
    props.source.kind,
    props.source.environmentId,
    props.source.threadId,
    props.source.projectId,
    props.source.experimental_hostId,
  ]);

  // Delegate targeted line-range jumps and non-vault Markdown to BB's Original + file-links fallback
  if (
    props.experimental_lineRange != null ||
    !ctx ||
    !ctx.vaultRoot ||
    !ctx.relPath ||
    !ctx.documentPath ||
    !ctx.hostId
  ) {
    return <OriginalWithFileLinks {...props} />;
  }

  const liveTarget = buildLiveTarget(props, ctx.hostId);
  if (!liveTarget) {
    return <OriginalWithFileLinks {...props} />;
  }

  return (
    <FilePreview
      target={liveTarget}
      renderPreview={(file) => (
        <NoteView
          content={file.content}
          fileUrl={file.url}
          vaultRoot={ctx.vaultRoot!}
          vaultName={ctx.vaultName ?? 'Vault'}
          relPath={ctx.relPath!}
          documentPath={ctx.documentPath!}
          hostId={ctx.hostId!}
          workspaceRoot={ctx.workspaceRoot}
          environmentId={props.source.environmentId}
          sourceKind={props.source.kind}
        />
      )}
    />
  );
}

function ObsidianFileOpener(props: PluginFileOpenerProps) {
  const key = [
    props.path,
    props.source.kind,
    props.source.environmentId,
    props.source.threadId,
    props.source.experimental_hostId,
  ].join('\0');
  return <ObsidianFileOpenerInner key={key} {...props} />;
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: 'obsidian',
    title: 'Obsidian',
    extensions: ['md', 'markdown'],
    component: ObsidianFileOpener,
  });

  app.slots.navPanel({
    id: 'vault',
    title: 'Vault',
    icon: 'Explore',
    path: 'vault',
    component: VaultPage,
    experimental_sidebar: VaultSidebar,
  });

  app.slots.experimental_appOverlay({
    id: 'quick-switcher',
    component: QuickSwitcherOverlay,
  });

  app.commands.register({
    id: 'quick-switcher',
    title: 'Obsidian: Quick Switcher',
    defaultShortcut: { key: 'o', alt: true },
    run: () => {
      setQuickSwitcherOpen(true);
    },
  });

  app.commands.register({
    id: 'open-in-obsidian',
    title: 'Obsidian: Open current note in Obsidian',
    isAvailable: () => getStoreSnapshot().activeNote !== null,
    run: () => {
      const note = getStoreSnapshot().activeNote;
      if (!note) return;
      window.location.assign(buildObsidianUri(note.absolutePath));
    },
  });
});
