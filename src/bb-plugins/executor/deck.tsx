import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { documentFor, frameRequest, htmlResource, type AppView, type FrameTheme, type RequestApp, type View } from './src/apps.ts';
import './deck.css';

export function ToolRepair({ repair }: { repair: NonNullable<View['repair']> }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="ea-repair" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <strong>Tool repair</strong>
        <span>{repair.rulesApplied.join(' · ')}</span>
        <b>{open ? 'Hide' : 'Before / After'}</b>
      </summary>
      <div>
        {(['before', 'after'] as const).map((key) => (
          <section key={key}>
            <strong>{key === 'before' ? 'Before' : 'After'}</strong>
            <pre>{JSON.stringify(repair[key], null, 2)}</pre>
          </section>
        ))}
      </div>
    </details>
  );
}

function move(parent: HTMLElement | null, child: HTMLElement | null) {
  if (!parent || !child || child.parentNode === parent) return;
  if (child.isConnected && parent.isConnected && 'moveBefore' in parent && typeof parent.moveBefore === 'function')
    parent.moveBefore(child, null);
  else parent.appendChild(child);
}

interface Popout {
  threadId: string;
  id: string;
  title: string;
  target: HTMLElement | null;
  restore: () => void;
}
let popped: Popout | null = null;
const subscribers = new Set<() => void>();
function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}
function publish(next: Popout | null) {
  if (popped && popped.id !== next?.id) popped.restore();
  popped = next;
  subscribers.forEach((fn) => fn());
}
const snapshot = () => popped;
export function AppPanel({ threadId }: { threadId: string }) {
  const active = useSyncExternalStore(subscribe, snapshot, () => null);
  const panel = active?.threadId === threadId ? active : null;
  const target = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!panel || !target.current) return;
    const element = target.current;
    publish({ ...panel, target: element });
    back.current?.focus();
    return () => {
      if (popped?.target === element) publish(null);
    };
  }, [panel?.id]);
  return panel ? (
    <aside className="ea-panel" aria-label={`${panel.title} side panel`} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        publish(null);
      }
    }}>
      <div className="ea-bar">
        <button ref={back} type="button" className="ea-end" onClick={() => publish(null)}>
          Return
        </button>
      </div>
      <div ref={target} />
    </aside>
  ) : (
    <p className="ea-empty">Use Pop out on an app to view it here.</p>
  );
}

function themeOf(element: Element): FrameTheme {
  const style = getComputedStyle(element);
  const dark = element.closest('.dark,[data-theme="dark"]') || style.colorScheme === 'dark';
  return { scheme: dark ? 'dark' : 'light', color: style.color };
}

interface FrameProps {
  app: AppView;
  active: boolean;
  request: RequestApp;
  ready: () => void;
  expanded: boolean;
}

function Frame({ app, active, request, ready, expanded }: FrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const [shell, setShell] = useState<{ html: string; nonce: string }>();
  const [failed, setFailed] = useState(false);
  const [height, setHeight] = useState(300);
  const [loaded, setLoaded] = useState(false);
  const latest = useRef({ active, request, ready, app, expanded });
  latest.current = { active, request, ready, app, expanded };
  useEffect(() => {
    let live = true;
    void latest.current
      .request(app.id, { method: 'resources/read', params: { uri: app.uri } })
      .then((value) => {
        const result = htmlResource(value, app.uri);
        if (!result) throw Error('Missing HTML');
        const nonce = crypto.randomUUID();
        if (live && wrapper.current)
          setShell({ html: documentFor(result.text, nonce, app.name, themeOf(wrapper.current)), nonce });
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [app.id, app.uri, app.name]);

  useEffect(() => {
    if (!loaded && !failed) return;
    // Leave the previous frame on top for a full paint and a short settling interval.
    const timer = setTimeout(() => latest.current.ready(), 100);
    return () => clearTimeout(timer);
  }, [loaded, failed]);

  useLayoutEffect(() => {
    const element = frame.current;
    if (!element || !shell) return;
    let port: MessagePort | undefined;
    let initialized = false;
    let busy = false;
    const context = () => ({
      theme: themeOf(wrapper.current ?? element).scheme,
      displayMode: 'inline',
      containerDimensions: { width: element.clientWidth, maxHeight: 720 },
    });
    const send = (obj: object) => {
      port?.postMessage({ jsonrpc: '2.0', ...obj });
    };
    const paint = () => {
      const theme = themeOf(wrapper.current ?? element);
      element.style.colorScheme = theme.scheme;
      port?.postMessage({ bbTheme: theme });
    };
    paint();
    const sync = () => {
      if (initialized) send({ method: 'ui/notifications/host-context-changed', params: context() });
    };
    const receive = async (event: MessageEvent<unknown>) => {
      if (event.data === 'escape' && latest.current.active && latest.current.expanded) return publish(null);
      const rpc = frameRequest(event.data);
      if (!rpc) return;
      if ('error' in rpc) return send(rpc);
      const refuse = () => {
        if ('id' in rpc) send({ id: rpc.id, error: { code: -32000, message: 'Request unavailable or declined.' } });
      };
      if (rpc.method === 'ui/initialize') {
        initialized = true;
        send({
          id: rpc.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'BB', version: '1' },
            hostCapabilities: { serverTools: {}, serverResources: {} },
            hostContext: context(),
          },
        });
        return;
      }
      if (!initialized) return refuse();
      if (rpc.method === 'ui/notifications/initialized') {
        send({ method: 'ui/notifications/tool-input', params: { arguments: latest.current.app.input } });
        send({ method: 'ui/notifications/tool-result', params: latest.current.app.result });
        return;
      }
      if (rpc.method === 'ui/notifications/size-changed') {
        setHeight(Math.ceil(Math.min(720, Math.max(120, rpc.params.height))));
        return;
      }
      if (busy || !latest.current.active) return refuse();
      const sender = port;
      busy = true;
      try {
        if (rpc.method === 'tools/call') {
          if (!latest.current.app.tools.includes(rpc.params.name)) return refuse();
        } else if (rpc.params.uri !== app.uri) return refuse();
        const result = await latest.current.request(app.id, rpc);
        if (sender === port) send({ id: rpc.id, result });
      } catch {
        if (sender === port) refuse();
      } finally {
        if (sender === port) busy = false;
      }
    };
    const connect = (event: MessageEvent<unknown>) => {
      if (event.source !== element.contentWindow || event.origin !== 'null' || event.data !== shell.nonce) return;
      if (!event.ports[0]) return;
      port?.close();
      port = event.ports[0];
      initialized = busy = false;
      port.onmessage = receive;
      paint();
    };
    window.addEventListener('message', connect);
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    resize?.observe(element);
    const theme = new MutationObserver(() => {
      paint();
      sync();
    });
    for (let node: Element | null = wrapper.current; node; node = node.parentElement)
      theme.observe(node, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
    return () => {
      port?.close();
      port = undefined;
      window.removeEventListener('message', connect);
      resize?.disconnect();
      theme.disconnect();
    };
  }, [shell, app.id, app.uri]);
  const scale = expanded ? 1 : 0.82;
  return (
    <div ref={wrapper} className="ea-frame" data-active={active} inert={!active} style={{ height: Math.ceil(height * scale) }}>
      {failed ? (
        <p role="status">App unavailable. Run the tool again.</p>
      ) : (
        shell && (
          <iframe
            ref={frame}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            title={app.name}
            style={{ width: 100 / scale + '%', height, transform: 'scale(' + scale + ')', opacity: loaded ? 1 : 0 }}
            srcDoc={shell.html}
            onLoad={() => setLoaded(true)}
          />
        )
      )}
    </div>
  );
}

export function AppDeck({
  apps,
  request,
  openPanel,
  threadId,
}: {
  threadId: string;
  apps: AppView[];
  request: RequestApp;
  openPanel: () => boolean;
}) {
  const [index, setIndex] = useState(0);
  const [wanted, setWanted] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState(false);
  const [ready, setReady] = useState<Set<string>>(() => new Set());
  const panel = useSyncExternalStore(subscribe, snapshot, () => null);
  const home = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const popButton = useRef<HTMLButtonElement>(null);
  const inPanel = useRef(false);
  const reloads = typeof Element !== 'undefined' && !('moveBefore' in Element.prototype);
  const current = apps[index];
  const target = panel && panel.id === current?.id ? panel.target : null;
  useLayoutEffect(() => {
    move(target ?? home.current, stage.current);
    if (!target && inPanel.current) popButton.current?.focus();
    inPanel.current = !!target;
  }, [target, current?.id]);
  useLayoutEffect(
    () => () => {
      if (popped?.id === current?.id) publish(null);
    },
    [current?.id],
  );

  useEffect(() => {
    const next = apps[wanted];
    if (next && ready.has(next.id)) setIndex(wanted);
  }, [wanted, ready, apps]);
  if (!current) return null;
  const step = (direction: number) => setWanted((i) => Math.max(0, Math.min(apps.length - 1, i + direction)));
  return (
    <section
      className="ea-deck"
      aria-label="MCP Apps"
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || hidden || target) return;
        if (['ArrowLeft', '[', 'ArrowRight', ']'].includes(e.key)) {
          e.preventDefault();
          step(e.key === 'ArrowLeft' || e.key === '[' ? -1 : 1);
        }
      }}
    >
      <div className="ea-bar">
        {target ? (
          <>
            <span>
              {current.name} is open in the side panel{apps.length > 1 && ` · ${index + 1} / ${apps.length}`}
            </span>
            <button type="button" onClick={() => publish(null)}>
              Return
            </button>
          </>
        ) : (
          <>
            {!hidden && (
              <>
                <button
                  type="button"
                  aria-label="Previous MCP App view"
                  aria-keyshortcuts="[ ArrowLeft"
                  title="Previous view ([ or left arrow)"
                  disabled={wanted === 0}
                  onClick={() => step(-1)}
                >
                  ‹
                </button>
                <span aria-live="polite" title={`${current.name} · ${current.uri}`}>
                  {index + 1} / {apps.length}
                  <span className="ea-sr-only"> {current.name}</span>
                </span>
                <button
                  type="button"
                  aria-label="Next MCP App view"
                  aria-keyshortcuts="] ArrowRight"
                  title="Next view (] or right arrow)"
                  disabled={wanted === apps.length - 1}
                  onClick={() => step(1)}
                >
                  ›
                </button>
              </>
            )}
            {hidden && <span>MCP Apps · {apps.length}</span>}
            <button type="button" className="ea-end" aria-expanded={!hidden} onClick={() => setHidden((v) => !v)}>
              {hidden ? 'Show' : 'Hide'}
            </button>
            {!hidden && (
              <button
                type="button"
                ref={popButton}
                onClick={() => {
                  publish({
                    threadId,
                    id: current.id,
                    title: current.name,
                    target: null,
                    restore: () => move(home.current, stage.current),
                  });
                  const opened = openPanel();
                  if (!opened) publish(null);
                  setError(!opened);
                }}
              >
                Pop out
              </button>
            )}
          </>
        )}
      </div>
      {reloads && !hidden && !target && <p className="ea-empty">Pop out and Return reload this app. Save drafts first.</p>}
      {error && <span role="alert">Side panel unavailable here.</span>}
      <div ref={home} hidden={hidden || !!target}>
        <div ref={stage} className="ea-stage" aria-busy={!ready.has(current.id)}>
          {apps.map((app, i) => (
            <Frame
              key={app.id}
              app={app}
              active={!hidden && i === index}
              expanded={!!target}
              request={request}
              ready={() => setReady((set) => new Set(set).add(app.id))}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
