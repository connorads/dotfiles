import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');
const DIST_APP_JS = path.join(PLUGIN_ROOT, 'dist', 'app.js');
const DIST_APP_CSS = path.join(PLUGIN_ROOT, 'dist', 'app.css');

function loadPlaywrightChromium() {
  const bin = fs.realpathSync(
    execFileSync('mise', ['which', 'playwright'], { encoding: 'utf8' }).trim(),
  );
  const pwPath = path.resolve(path.dirname(bin), '..', 'playwright');
  const requireFromHere = createRequire(import.meta.url);
  return requireFromHere(pwPath).chromium;
}

function buildReactVendorBundle() {
  const requireFromPlugin = createRequire(path.join(PLUGIN_ROOT, 'package.json'));
  const reactDir = path.dirname(requireFromPlugin.resolve('react/package.json'));
  const reactDomDir = path.dirname(requireFromPlugin.resolve('react-dom/package.json'));
  const requireFromReactDom = createRequire(path.join(reactDomDir, 'package.json'));
  const schedulerDir = path.dirname(requireFromReactDom.resolve('scheduler/package.json'));

  const entries = [
    ['react', path.join(reactDir, 'cjs', 'react.production.js')],
    ['react/jsx-runtime', path.join(reactDir, 'cjs', 'react-jsx-runtime.production.js')],
    ['scheduler', path.join(schedulerDir, 'cjs', 'scheduler.production.js')],
    ['react-dom', path.join(reactDomDir, 'cjs', 'react-dom.production.js')],
    ['react-dom/client', path.join(reactDomDir, 'cjs', 'react-dom-client.production.js')],
  ];

  const chunks = [
    'globalThis.process = { env: { NODE_ENV: "production" } };',
    'const __cjs = Object.create(null);',
    'function __def(id, fn) {',
    '  const mod = { exports: {} };',
    '  fn(mod, mod.exports, dep => {',
    '    if (!(dep in __cjs)) throw new Error("Missing CJS module: " + dep);',
    '    return __cjs[dep];',
    '  });',
    '  __cjs[id] = mod.exports;',
    '}',
  ];

  for (const [id, filePath] of entries) {
    const src = fs.readFileSync(filePath, 'utf8');
    chunks.push(`__def(${JSON.stringify(id)}, function(module, exports, require) {\n${src}\n});`);
  }

  chunks.push(
    'globalThis.__vendorReact = { React: __cjs["react"], jsxRuntime: __cjs["react/jsx-runtime"], ReactDOMClient: __cjs["react-dom/client"] };',
  );
  return chunks.join('\n');
}

function buildHarnessRuntimeScript() {
  return `
const { React, jsxRuntime, ReactDOMClient } = globalThis.__vendorReact;

function IconShim(props) {
  const { name, className, fallback: _fallback, ...rest } = props;
  return React.createElement(
    'svg',
    {
      ...rest,
      className,
      'data-icon': name,
      width: 12,
      height: 12,
      viewBox: '0 0 12 12',
    },
    React.createElement('rect', { width: 12, height: 12, rx: 2, fill: 'currentColor' }),
  );
}

function ProviderIconShim(props) {
  return React.createElement(
    'svg',
    {
      className: props.className,
      'aria-hidden': true,
      width: 12,
      height: 12,
      viewBox: '0 0 12 12',
    },
    React.createElement('circle', { cx: 6, cy: 6, r: 5, fill: 'currentColor' }),
  );
}

const PROVIDERS_VALUE = {
  providers: [{ id: 'anthropic', icon: { glyph: 'A' } }],
};

const harness = {
  rpcCounts: Object.create(null),
  rpcLog: [],
  copies: [],
  openedTabs: [],
  navigatedThreads: [],
  realtimeListeners: new Map(),
  threadId: 'thr_origin',
  runsById: new Map(),
  journalsById: new Map(),
  journalErrorsById: new Map(),
  activeRunIds: [],
  stopMode: 'false',
  stopTransitionsStatus: true,
  slots: {
    banners: new Map(),
    directives: new Map(),
    tabs: new Map(),
    interactions: new Map(),
  },
  root: null,
  emitRealtime(channel, payload) {
    const set = this.realtimeListeners.get(channel);
    if (!set) return;
    for (const fn of [...set]) fn(payload);
  },
  handleRpc(method, input) {
    this.rpcCounts[method] = (this.rpcCounts[method] || 0) + 1;
    this.rpcLog.push({ method, input });
    if (method === 'runPatch') return Promise.resolve('@@ -1 +1 @@' + String.fromCharCode(10) + '+revision ' + this.revision);
    if (method === 'runApps') return Promise.resolve([this.app]);
    if (method === 'appRequest' && input.method === 'resources/read') {
      return Promise.resolve({ contents: [{ uri: this.app.uri, mimeType: 'text/html;profile=mcp-app', text: this.html }] });
    }
    if (method === 'runView') {
      const run = this.runsById.get(input.runId) ?? null;
      return Promise.resolve({ run: run ? structuredClone(run) : null });
    }
    if (method === 'threadRuns') {
      const runs = this.activeRunIds
        .map(id => this.runsById.get(id))
        .filter(Boolean)
        .map(r => ({
          id: r.id,
          label: r.label,
          status: r.status,
          phase: r.phase,
          backgrounded: r.backgrounded,
          startedAt: r.startedAt,
          updatedAt: r.updatedAt,
          finishedAt: r.finishedAt,
          callCount: r.calls.length,
          runningCallCount: r.calls.filter(c => c.status === 'running').length,
          error: r.error,
        }));
      return Promise.resolve({ runs });
    }
    if (method === 'runJournal') {
      const errMsg = this.journalErrorsById.get(input.runId);
      if (errMsg) return Promise.reject(new Error(errMsg));
      const entries = this.journalsById.get(input.runId) ?? [];
      return Promise.resolve({ entries: structuredClone(entries) });
    }
    if (method === 'stopRun') {
      if (this.stopMode === 'true') {
        const run = this.runsById.get(input.runId);
        if (run && this.stopTransitionsStatus) {
          run.status = 'stopped';
          run.finishedAt = Date.now();
          run.updatedAt = run.finishedAt;
        }
        return Promise.resolve({ stopped: true });
      }
      return Promise.resolve({ stopped: false });
    }
    return Promise.reject(new Error('Unknown RPC method: ' + method));
  },
  resetCounts() {
    this.rpcCounts = Object.create(null);
    this.rpcLog = [];
  },
  mount(mode, config) {
    const container = document.getElementById('app');
    if (this.root) {
      this.root.unmount();
      this.root = null;
    }
    this.root = ReactDOMClient.createRoot(container);
    const RunDirective = this.slots.directives.get('bb-codemode-run');
    const ActiveRunsBanner = this.slots.banners.get('active-runs');
    const RunDetailPanel = this.slots.tabs.get('codemode-run');
    const ScriptApproval = this.slots.interactions.get('executor-approval');

    if (mode === 'evidence') {
      this.root.render(React.createElement('main', { className: 'harness-grid' },
        React.createElement(RunDirective, { message: { threadId: this.threadId }, attributes: { id: 'run_live' } }),
        React.createElement(this.slots.tabs.get('codemode-app'), { threadId: this.threadId }),
      ));
      return;
    }
    if (mode === 'interactive') {
      const tree = React.createElement(
        'div',
        { className: 'harness-grid' },
        React.createElement(
          'div',
          { id: 'slot-banner', className: 'harness-slot' },
          React.createElement(ActiveRunsBanner, null),
        ),
        React.createElement(
          'div',
          { id: 'slot-card', className: 'harness-slot' },
          React.createElement(RunDirective, {
            message: { threadId: this.threadId },
            attributes: { id: config.cardRunId },
            source: '::bb-codemode-run{id="' + config.cardRunId + '"}',
          }),
        ),
        React.createElement(
          'div',
          { id: 'slot-panel', className: 'harness-panel-host' },
          React.createElement(RunDetailPanel, {
            threadId: this.threadId,
            params: { runId: config.panelRunId },
          }),
        ),
      );
      this.root.render(tree);
      return;
    }

    if (mode === 'prune') {
      this.root.render(
        React.createElement(
          'div',
          { id: 'slot-prune', className: 'harness-slot' },
          React.createElement(RunDirective, {
            message: { threadId: this.threadId },
            attributes: { id: config.runId },
            source: '::bb-codemode-run{id="' + config.runId + '"}',
          }),
        ),
      );
      return;
    }

    if (mode === 'showcase') {
      const tree = React.createElement(
        'div',
        { className: 'harness-grid' },
        React.createElement(
          'div',
          { id: 'slot-banner', className: 'harness-slot' },
          React.createElement(ActiveRunsBanner, null),
        ),
        React.createElement(
          'div',
          { id: 'slot-card-main', className: 'harness-slot' },
          React.createElement(RunDirective, {
            message: { threadId: this.threadId },
            attributes: { id: config.mainRunId },
            source: '::bb-codemode-run{id="' + config.mainRunId + '"}',
          }),
        ),
        React.createElement(
          'div',
          { id: 'slot-card-err', className: 'harness-slot' },
          React.createElement(RunDirective, {
            message: { threadId: this.threadId },
            attributes: { id: config.errRunId },
            source: '::bb-codemode-run{id="' + config.errRunId + '"}',
          }),
        ),
        React.createElement(
          'div',
          { id: 'slot-panel', className: 'harness-panel-host' },
          React.createElement(RunDetailPanel, {
            threadId: this.threadId,
            params: { runId: config.mainRunId },
          }),
        ),
        React.createElement(
          'div',
          { id: 'slot-approval', className: 'harness-slot' },
          React.createElement(ScriptApproval, {
            interaction: {
              id: 'int_1',
              title: 'Approve tool call',
              payload: {
                kind: 'approval',
                tool: 'workspace.exec',
                message: 'Run build command in isolated checkout',
                args: { cmd: 'pnpm test' },
              },
            },
            submit: () => Promise.resolve(),
          }),
        ),
      );
      this.root.render(tree);
    }
  },
};

globalThis.__harness = harness;

const pluginSdkApp = {
  definePluginApp(setup) {
    return setup;
  },
  experimental_copyToClipboard({ text }) {
    harness.copies.push(text);
    return Promise.resolve(true);
  },
  experimental_Icon: IconShim,
  experimental_ProviderIcon: ProviderIconShim,
  experimental_useAppPanel() {
    return {
      openTab(req) {
        harness.openedTabs.push(req);
        return true;
      },
    };
  },
  experimental_useProviders() {
    return PROVIDERS_VALUE;
  },
  useBbNavigate() {
    return {
      toThread(id) {
        harness.navigatedThreads.push(id);
      },
    };
  },
  useComposer() {
    return {
      scope: { kind: 'thread', threadId: harness.threadId },
    };
  },
  useRealtime(channel, handler) {
    React.useEffect(() => {
      let set = harness.realtimeListeners.get(channel);
      if (!set) {
        set = new Set();
        harness.realtimeListeners.set(channel, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    }, [channel, handler]);
  },
  // Deliberately return a fresh object and function on every render to catch unstable-identity loops.
  useRpc() {
    return {
      call(method, input) {
        return harness.handleRpc(method, input);
      },
    };
  },
};

globalThis.__bbPluginRuntime = {
  react: React,
  jsxRuntime,
  pluginSdkApp,
};

import('/dist/app.js').then(mod => {
  const setup = mod.default;
  setup({
    composer: {
      customize(cfg) {
        for (const banner of cfg.banners || []) {
          harness.slots.banners.set(banner.id, banner.component);
        }
      },
    },
    slots: {
      messageDirective(spec) {
        harness.slots.directives.set(spec.id, spec.component);
      },
      experimental_tab(spec) {
        harness.slots.tabs.set(spec.id, spec.component);
      },
      pendingInteraction(spec) {
        harness.slots.interactions.set(spec.id, spec.component);
      },
    },
  });
  globalThis.__harnessReady = true;
});
`;
}

function buildIndexHtml() {
  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:,">
  <title>bb-codemode UI verification harness</title>
  <style>
    html[data-theme='light'] {
      --background: #ffffff;
      --foreground: #141416;
      --popover: #fafafa;
      --border: #d8d8de;
      --border-seam: #e4e4ea;
      --muted-foreground: #565864;
      --subtle-foreground: #6c6f7c;
      --surface-recessed: #f4f4f7;
      --surface-raised-solid: #ffffff;
      --bb-accent: #2563eb;
      --success: #15803d;
      --destructive: #dc2626;
      --destructive-text: #b91c1c;
      --warning: #d97706;
      --warning-text: #b45309;
      --ring: #2563eb;
      --input: #d0d0d8;
      --radius: 8px;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    html[data-theme='dark'] {
      --background: #111215;
      --foreground: #f2f3f5;
      --popover: #181a1f;
      --border: #2c2f38;
      --border-seam: #242730;
      --muted-foreground: #a0a4b2;
      --subtle-foreground: #7e8291;
      --surface-recessed: #16181d;
      --surface-raised-solid: #1b1d23;
      --bb-accent: #60a5fa;
      --success: #4ade80;
      --destructive: #ef4444;
      --destructive-text: #f87171;
      --warning: #f59e0b;
      --warning-text: #fbbf24;
      --ring: #60a5fa;
      --input: #343844;
      --radius: 8px;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 12px;
      background: var(--background);
      color: var(--foreground);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    }
    .harness-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 16px;
      width: 100%;
      max-width: 100%;
    }
    .harness-slot {
      width: 100%;
      min-width: 0;
    }
    .harness-panel-host {
      width: 100%;
      max-width: 420px;
      min-width: 0;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
  </style>
  <link rel="stylesheet" href="/dist/app.css" />
</head>
<body>
  <div id="app"></div>
  <script src="/vendor/react-bundle.js"></script>
  <script type="module" src="/harness.js"></script>
</body>
</html>`;
}

async function startHarnessServer() {
  assert.ok(fs.existsSync(DIST_APP_JS), `Missing built bundle: ${DIST_APP_JS}`);
  assert.ok(fs.existsSync(DIST_APP_CSS), `Missing built stylesheet: ${DIST_APP_CSS}`);

  const reactVendorJs = buildReactVendorBundle();
  const harnessJs = buildHarnessRuntimeScript();
  const indexHtml = buildIndexHtml();
  const appJs = fs.readFileSync(DIST_APP_JS, 'utf8');
  const appCss = fs.readFileSync(DIST_APP_CSS, 'utf8');

  const probes = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/probe') {
      probes.push(reqUrl.search);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<script>parent.postMessage({jsonrpc:"2.0",id:2,method:"ui/initialize"}, "*")</script>');
      return;
    }
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
      return;
    }
    if (reqUrl.pathname === '/vendor/react-bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(reactVendorJs);
      return;
    }
    if (reqUrl.pathname === '/harness.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(harnessJs);
      return;
    }
    if (reqUrl.pathname === '/dist/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(appJs);
      return;
    }
    if (reqUrl.pathname === '/dist/app.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end(appCss);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object', 'Expected bound HTTP server address');
  return { server, probes, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function makeFixtures() {
  const now = Date.now();
  const longCwd =
    '/example/workspace/very-deeply-nested/unbroken-segment-alpha/beta/gamma/delta/epsilon/project-checkout-0123456789';
  const longUrlError =
    'https://internal.example.invalid/api/v1/runs/cm_very_long_unbroken_error_segment_without_whitespace_0123456789abcdef0123456789abcdef/journal?trace=98765432109876543210';

  const bigResultObj = {};
  for (let i = 1; i <= 38; i += 1) {
    bigResultObj[`metric_${String(i).padStart(2, '0')}`] = `value_${i}`;
  }
  const bigResultJson = JSON.stringify(bigResultObj);

  const liveRun = {
    id: 'run_live',
    originThreadId: 'thr_origin',
    projectId: 'proj_1',
    environmentId: 'env_1',
    label: 'Verify build & audit modules',
    status: 'running',
    phase: 'Inspect',
    backgrounded: true,
    startedAt: now - 4000,
    updatedAt: now - 1000,
    finishedAt: null,
    returnBytes: null,
    spilledPath: null,
    error: null,
    logs: ['log line 1', 'log line 2'],
    calls: [
      {
        id: 'call_exec_1',
        seq: 1,
        kind: 'workspace',
        durability: 'read',
        label: 'workspace.exec: pnpm test',
        phase: 'Inspect',
        status: 'succeeded',
        providerId: null,
        model: null,
        reasoningLevel: null,
        threadId: null,
        worktreeBranch: null,
        clampedFull: false,
        breakerTripped: false,
        startedAt: now - 3500,
        finishedAt: now - 2500,
        error: null,
      },
      {
        id: 'call_mcp_2',
        seq: 2,
        kind: 'mcp',
        durability: 'read',
        label: 'mcp.search: docs',
        phase: 'Inspect',
        status: 'running',
        providerId: null,
        model: null,
        reasoningLevel: null,
        threadId: null,
        worktreeBranch: null,
        clampedFull: false,
        breakerTripped: false,
        startedAt: now - 2000,
        finishedAt: null,
        error: null,
      },
    ],
    resultJson: null,
  };

  const liveJournal = [
    {
      runId: 'run_live',
      seq: 1,
      kind: 'workspace',
      durability: 'read',
      label: 'workspace.exec: pnpm test',
      argsHash: 'h1',
      status: 'succeeded',
      inputJson: JSON.stringify({
        op: 'exec',
        cmd: 'pnpm test',
        opts: { cwd: longCwd },
      }),
      resultJson: JSON.stringify({
        exitCode: 0,
        stdout: 'All 42 tests passed.\n',
        stderr: '',
        timedOut: false,
        truncated: false,
      }),
      error: null,
      threadId: null,
      createdAt: now - 3500,
      updatedAt: now - 2500,
    },
    {
      runId: 'run_live',
      seq: 2,
      kind: 'mcp',
      durability: 'read',
      label: 'mcp.search: docs',
      argsHash: 'h2',
      status: 'running',
      inputJson: JSON.stringify({ query: 'quickjs sandbox' }),
      resultJson: null,
      error: null,
      threadId: null,
      createdAt: now - 2000,
      updatedAt: now - 1500,
    },
  ];

  const secondActiveRun = {
    id: 'run_second',
    originThreadId: 'thr_origin',
    projectId: 'proj_1',
    environmentId: 'env_1',
    label: 'Secondary parallel scan',
    status: 'running',
    phase: 'Scan',
    backgrounded: true,
    startedAt: now - 1500,
    updatedAt: now - 500,
    finishedAt: null,
    returnBytes: null,
    spilledPath: null,
    error: null,
    logs: [],
    calls: [],
    resultJson: null,
  };

  const pruneRun = {
    id: 'run_prune',
    originThreadId: 'thr_origin',
    projectId: 'proj_1',
    environmentId: 'env_1',
    label: 'Agent spawn thread binding',
    status: 'running',
    phase: 'Review',
    backgrounded: false,
    startedAt: now - 2000,
    updatedAt: now - 500,
    finishedAt: null,
    returnBytes: null,
    spilledPath: null,
    error: null,
    logs: [],
    calls: [
      {
        id: 'call_agent_1',
        seq: 1,
        kind: 'agent',
        durability: 'agent',
        label: 'Security reviewer',
        phase: 'Review',
        status: 'running',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        reasoningLevel: 'high',
        threadId: null,
        worktreeBranch: 'cm/review-1',
        clampedFull: false,
        breakerTripped: false,
        startedAt: now - 1800,
        finishedAt: null,
        error: null,
      },
    ],
    resultJson: null,
  };

  const pruneJournal = [
    {
      runId: 'run_prune',
      seq: 1,
      kind: 'agent',
      durability: 'agent',
      label: 'Security reviewer',
      argsHash: 'ha1',
      status: 'running',
      inputJson: JSON.stringify({ prompt: 'Inspect boundary checks' }),
      resultJson: null,
      error: null,
      threadId: null,
      createdAt: now - 1800,
      updatedAt: now - 500,
    },
  ];

  const showcaseMainRun = {
    ...structuredClone(liveRun),
    id: 'run_showcase',
    status: 'succeeded',
    finishedAt: now - 100,
    returnBytes: Buffer.byteLength(bigResultJson, 'utf8'),
    resultJson: bigResultJson,
    logs: Array.from({ length: 12 }, (_, idx) => `showcase log line ${idx + 1}`),
    calls: [
      liveRun.calls[0],
      {
        ...liveRun.calls[1],
        status: 'succeeded',
        finishedAt: now - 400,
        providerId: 'anthropic',
        model: 'claude-sonnet-4-20250514',
      },
    ],
  };

  const showcaseMainJournal = liveJournal.map(entry => ({
    ...entry,
    runId: 'run_showcase',
    status: 'succeeded',
    resultJson: entry.resultJson ?? JSON.stringify({ hits: ['sandbox.ts'] }),
  }));

  const showcaseErrRun = {
    ...structuredClone(liveRun),
    id: 'run_err',
    label: 'Error wrapping & retry check',
    status: 'failed',
    finishedAt: now - 200,
    error: `Run failed at ${longUrlError}`,
    calls: [
      {
        ...liveRun.calls[0],
        id: 'call_err_1',
        status: 'failed',
        error: `Call error: ${longUrlError}`,
      },
    ],
  };

  return {
    longCwd,
    longUrlError,
    liveRun,
    liveJournal,
    secondActiveRun,
    pruneRun,
    pruneJournal,
    showcaseMainRun,
    showcaseMainJournal,
    showcaseErrRun,
  };
}

async function seedPageHarness(page, fixtures) {
  await page.waitForFunction(() => globalThis.__harnessReady === true);
  await page.evaluate(f => {
    const h = globalThis.__harness;
    h.runsById.set(f.liveRun.id, f.liveRun);
    h.journalsById.set(f.liveRun.id, f.liveJournal);
    h.runsById.set(f.secondActiveRun.id, f.secondActiveRun);
    h.runsById.set(f.pruneRun.id, f.pruneRun);
    h.journalsById.set(f.pruneRun.id, f.pruneJournal);
    h.runsById.set(f.showcaseMainRun.id, f.showcaseMainRun);
    h.journalsById.set(f.showcaseMainRun.id, f.showcaseMainJournal);
    h.runsById.set(f.showcaseErrRun.id, f.showcaseErrRun);
    h.journalErrorsById.set(f.showcaseErrRun.id, f.longUrlError);
    h.activeRunIds = [f.liveRun.id];
  }, fixtures);
}

async function assertInteractiveBehaviour(page, fixtures) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
    globalThis.__harness.resetCounts();
    globalThis.__harness.mount('interactive', { cardRunId: 'run_live', panelRunId: 'run_live' });
  });

  await page.locator('#slot-card .cm-title').waitFor({ state: 'visible' });
  await page.locator('#slot-panel .cm-panel-title').waitFor({ state: 'visible' });
  await page.locator('#slot-banner .cm-banner-title').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);

  // 1. Unstable useRpc reference resilience: bounded initial RPC calls, 0 journal fetches.
  const initialCounts = await page.evaluate(() => ({ ...globalThis.__harness.rpcCounts }));
  assert.equal(initialCounts.threadRuns, 1, `Expected 1 threadRuns call, got ${initialCounts.threadRuns}`);
  assert.equal(initialCounts.runView, 3, `Expected 3 runView calls (card+panel+banner), got ${initialCounts.runView}`);
  assert.equal(initialCounts.runJournal ?? 0, 0, 'Expected 0 runJournal calls before expanding any row');

  // 2. Expand workspace.exec call row and verify journal input/output render once.
  const execRowBtn = page.locator('#slot-card .cm-call-main', { hasText: 'workspace.exec: pnpm test' });
  await execRowBtn.click();
  await page.locator('#slot-card .cm-call-detail').waitFor({ state: 'visible' });
  const detailText = await page.locator('#slot-card .cm-call-detail').textContent();
  assert.ok(detailText?.includes('pnpm test'), 'Expected expanded exec detail to show command');
  assert.ok(detailText?.includes('All 42 tests passed.'), 'Expected expanded exec detail to show stdout');

  const afterExpandCounts = await page.evaluate(() => ({ ...globalThis.__harness.rpcCounts }));
  assert.equal(afterExpandCounts.runJournal, 1, 'Expected exactly 1 runJournal call on expand');

  // 3. Stream 5 log ticks bumping run.updatedAt without changing calls -> ZERO journal refetches.
  for (let tick = 1; tick <= 5; tick += 1) {
    await page.evaluate(t => {
      const h = globalThis.__harness;
      const run = h.runsById.get('run_live');
      run.logs.push(`streamed log tick ${t}a`, `streamed log tick ${t}b`);
      run.updatedAt += 1000;
      h.emitRealtime('bb-codemode-changed', { runId: 'run_live', threadId: 'thr_origin' });
    }, tick);
    await page.locator('#slot-card .cm-foot-num', { hasText: String(2 + tick * 2) }).waitFor();
  }
  await page.waitForTimeout(150);

  const afterLogTicksCounts = await page.evaluate(() => ({ ...globalThis.__harness.rpcCounts }));
  assert.equal(
    afterLogTicksCounts.runJournal,
    1,
    `Expected 0 journal refetches on log ticks, got ${afterLogTicksCounts.runJournal}`,
  );

  // 4. Bounded rendered logs: push 250 lines and verify cap at 200 lines + truncation note.
  await page.evaluate(() => {
    const h = globalThis.__harness;
    const run = h.runsById.get('run_live');
    run.logs = Array.from({ length: 250 }, (_, idx) => `log line ${idx + 1}`);
    run.updatedAt += 1000;
    h.emitRealtime('bb-codemode-changed', { runId: 'run_live', threadId: 'thr_origin' });
  });
  await page.locator('#slot-card .cm-foot-toggle', { hasText: 'Logs' }).click();
  const cardLogPre = page.locator('#slot-card .cm-card-drawer pre.cm-code-block');
  await cardLogPre.waitFor({ state: 'visible' });
  const cardLogLines = (await cardLogPre.textContent())?.split('\n') ?? [];
  assert.equal(cardLogLines.length, 200, `Expected 200 bounded log lines, got ${cardLogLines.length}`);
  assert.equal(cardLogLines[0], 'log line 51', 'Expected bounded logs to keep tail lines');
  assert.equal(cardLogLines[199], 'log line 250', 'Expected bounded logs to include newest line');
  const truncationNote = await page.locator('#slot-card .cm-card-drawer .cm-detail-note').textContent();
  assert.ok(truncationNote?.includes('200') && truncationNote?.includes('250'), 'Expected log truncation note');

  // 5. ActiveRunsBanner stability across 1 <-> 2 active runs (no remount).
  const bannerTrigger = page.locator('#slot-banner .cm-banner-trigger');
  await bannerTrigger.click();
  assert.equal(await bannerTrigger.getAttribute('aria-expanded'), 'true');
  await page.evaluate(() => {
    const card = document.querySelector('#slot-banner .cm-banner-card');
    if (card) card.__stayMountedMarker = 'run_live_dom_node';
  });

  await page.evaluate(() => {
    const h = globalThis.__harness;
    h.activeRunIds = ['run_live', 'run_second'];
    h.emitRealtime('bb-codemode-changed', { threadId: 'thr_origin' });
  });
  await page.locator('#slot-banner .cm-banner-summary', { hasText: '2 Code Mode runs active' }).waitFor();

  const markerAtTwo = await page.evaluate(() => {
    const cards = document.querySelectorAll('#slot-banner .cm-banner-card');
    const first = cards[0];
    const trigger = first?.querySelector('.cm-banner-trigger');
    return {
      count: cards.length,
      marker: first?.__stayMountedMarker ?? null,
      expanded: trigger?.getAttribute('aria-expanded') ?? null,
    };
  });
  assert.equal(markerAtTwo.count, 2);
  assert.equal(markerAtTwo.marker, 'run_live_dom_node', 'ActiveRunsBanner remounted row on 1 -> 2 transition');
  assert.equal(markerAtTwo.expanded, 'true', 'ActiveRunBannerRow lost open state on 1 -> 2 transition');

  await page.evaluate(() => {
    const h = globalThis.__harness;
    h.activeRunIds = ['run_live'];
    h.emitRealtime('bb-codemode-changed', { threadId: 'thr_origin' });
  });
  await page.locator('#slot-banner .cm-banner-summary').waitFor({ state: 'detached' });

  const markerBackToOne = await page.evaluate(() => {
    const card = document.querySelector('#slot-banner .cm-banner-card');
    const trigger = card?.querySelector('.cm-banner-trigger');
    return {
      marker: card?.__stayMountedMarker ?? null,
      expanded: trigger?.getAttribute('aria-expanded') ?? null,
    };
  });
  assert.equal(markerBackToOne.marker, 'run_live_dom_node', 'ActiveRunsBanner remounted row on 2 -> 1 transition');
  assert.equal(markerBackToOne.expanded, 'true', 'ActiveRunBannerRow lost open state on 2 -> 1 transition');

  // 6. inert keyboard focus protection on collapsed card body and collapsed phase.
  const cardHeadBtn = page.locator('#slot-card .cm-card-head-btn');
  await cardHeadBtn.click();
  assert.equal(await cardHeadBtn.getAttribute('aria-expanded'), 'false');
  const cardBodyInert = await page.evaluate(() => {
    const el = document.querySelector('#slot-card .cm-card-body-wrap');
    return Boolean(el && el.inert);
  });
  assert.equal(cardBodyInert, true, 'Collapsed card body must set inert=true');

  await cardHeadBtn.focus();
  await page.keyboard.press('Tab');
  const focusInsideCardBody = await page.evaluate(() => {
    const wrap = document.querySelector('#slot-card .cm-card-body-wrap');
    return Boolean(wrap && wrap.contains(document.activeElement));
  });
  assert.equal(focusInsideCardBody, false, 'Tab focus leaked into inert collapsed card body');

  await cardHeadBtn.click();
  const phaseToggle = page.locator('#slot-card .cm-phase-toggle');
  await phaseToggle.click();
  assert.equal(await phaseToggle.getAttribute('aria-expanded'), 'false');
  await phaseToggle.focus();
  await page.keyboard.press('Tab');
  const focusInsideCollapsedPhase = await page.evaluate(() => {
    const phaseCollapse = document.querySelector('#slot-card .cm-phase-group .cm-collapse');
    return Boolean(phaseCollapse && phaseCollapse.contains(document.activeElement));
  });
  assert.equal(focusInsideCollapsedPhase, false, 'Tab focus leaked into inert collapsed phase');

  // 7. Stop button handling: { stopped: false } clears busy state + shows status notice; { stopped: true } settles cleanly.
  const stopBtn = page.locator('#slot-card .cm-stop-btn');
  await page.evaluate(() => {
    globalThis.__harness.stopMode = 'false';
  });
  await stopBtn.click();
  await page.locator('#slot-card .cm-status-banner[role="status"]').waitFor({ state: 'visible' });
  const stopNoticeText = await page.locator('#slot-card .cm-status-banner[role="status"]').textContent();
  assert.ok(stopNoticeText && stopNoticeText.length > 0, 'Expected subtle status text on { stopped: false }');
  assert.equal(await stopBtn.isDisabled(), false, 'Stop button must not stick disabled after { stopped: false }');
  assert.equal((await stopBtn.textContent())?.trim(), 'Stop');

  // { stopped: true } without immediate status transition still clears busy state cleanly.
  await page.evaluate(() => {
    globalThis.__harness.stopMode = 'true';
    globalThis.__harness.stopTransitionsStatus = false;
  });
  await stopBtn.click();
  await page.waitForTimeout(100);
  assert.equal(await stopBtn.isDisabled(), false, 'Stop button must not stick disabled after { stopped: true }');

  // { stopped: true } with server transition to stopped settles the run cleanly.
  await page.evaluate(() => {
    globalThis.__harness.stopTransitionsStatus = true;
  });
  await stopBtn.click();
  await page.locator('#slot-card .cm-status-badge', { hasText: 'Stopped' }).waitFor({ state: 'visible' });
  assert.equal(await stopBtn.count(), 0, 'Stop button should unmount once run settles to Stopped');

  // 8. Prune expandedSeqs when call row gains threadId.
  await page.evaluate(() => {
    globalThis.__harness.resetCounts();
    globalThis.__harness.mount('prune', { runId: 'run_prune' });
  });
  const agentRowBtn = page.locator('#slot-prune .cm-call-main', { hasText: 'Security reviewer' });
  await agentRowBtn.waitFor({ state: 'visible' });
  await agentRowBtn.click();
  await page.locator('#slot-prune .cm-call-detail').waitFor({ state: 'visible' });
  const pruneBeforeBind = await page.evaluate(() => globalThis.__harness.rpcCounts.runJournal ?? 0);
  assert.equal(pruneBeforeBind, 1, 'Expected 1 runJournal call when expanding pre-thread agent row');

  await page.evaluate(() => {
    const h = globalThis.__harness;
    const run = h.runsById.get('run_prune');
    run.calls[0].threadId = 'thr_worker_42';
    run.updatedAt += 1000;
    h.emitRealtime('bb-codemode-changed', { runId: 'run_prune' });
  });
  await page
    .locator('#slot-prune .cm-call-main[title="Open worker thread thr_worker_42"]')
    .waitFor({ state: 'visible' });
  assert.equal(await page.locator('#slot-prune .cm-call-detail').count(), 0, 'Inline detail must close once threadId binds');

  await page.locator('#slot-prune .cm-call-main[title="Open worker thread thr_worker_42"]').click();
  const navigated = await page.evaluate(() => [...globalThis.__harness.navigatedThreads]);
  assert.ok(navigated.includes('thr_worker_42'), 'Clicking thread-bound row must navigate to worker thread');

  await page.evaluate(() => {
    const h = globalThis.__harness;
    const run = h.runsById.get('run_prune');
    run.calls[0].status = 'succeeded';
    run.calls[0].finishedAt = Date.now();
    run.updatedAt += 1000;
    h.emitRealtime('bb-codemode-changed', { runId: 'run_prune' });
  });
  await page.waitForTimeout(150);
  const pruneAfterUpdate = await page.evaluate(() => globalThis.__harness.rpcCounts.runJournal ?? 0);
  assert.equal(
    pruneAfterUpdate,
    1,
    `Expected pruned expandedSeqs to stop runJournal polling, got ${pruneAfterUpdate} calls`,
  );

  assert.ok(fixtures.liveRun.id === 'run_live');
}

async function assertShowcaseViewportAndTheme(page, viewport, theme) {
  await page.setViewportSize(viewport);
  await page.evaluate(t => {
    document.documentElement.dataset.theme = t;
    const h = globalThis.__harness;
    h.activeRunIds = ['run_second'];
    h.resetCounts();
    h.mount('showcase', { mainRunId: 'run_showcase', errRunId: 'run_err' });
  }, theme);

  await page.locator('#slot-card-main .cm-title').waitFor({ state: 'visible' });
  await page.locator('#slot-card-err .cm-title').waitFor({ state: 'visible' });
  await page.locator('#slot-panel .cm-panel-title').waitFor({ state: 'visible' });

  // Open Result drawer on main card to check <pre> clipping + specificity.
  await page.locator('#slot-card-main .cm-foot-toggle', { hasText: 'Result' }).click();
  await page.locator('#slot-card-main pre.cm-code-collapsed').waitFor({ state: 'visible' });

  // Expand exec row on main card (long cwd pill) and error row on err card (long unbroken error URL).
  await page.locator('#slot-card-main .cm-call-main', { hasText: 'workspace.exec: pnpm test' }).click();
  await page.locator('#slot-card-main .cm-detail-pill', { hasText: 'cwd:' }).waitFor({ state: 'visible' });

  await page.locator('#slot-card-err .cm-call-main', { hasText: 'workspace.exec: pnpm test' }).click();
  await page.locator('#slot-card-err .cm-detail-err').waitFor({ state: 'visible' });

  const metrics = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const surfaceOverflows = [];
    for (const el of document.querySelectorAll('.cm-card, .cm-panel, .cm-banner-stack')) {
      const diff = el.scrollWidth - el.clientWidth;
      if (diff > 1) {
        surfaceOverflows.push({ className: el.className, diff });
      }
    }

    const fs = sel => {
      const el = document.querySelector(sel);
      return el ? Number.parseFloat(getComputedStyle(el).fontSize) : null;
    };

    const collapsedPre = document.querySelector('#slot-card-main pre.cm-code-collapsed');
    const collapsedLines = collapsedPre?.textContent?.split('\n').length ?? 0;
    const preClipDelta = collapsedPre ? collapsedPre.scrollHeight - collapsedPre.clientHeight : 999;

    const cwdPill = document.querySelector('#slot-card-main .cm-detail-pill');
    const cwdStyle = cwdPill ? getComputedStyle(cwdPill) : null;
    const cwdRect = cwdPill?.getBoundingClientRect();
    const mainCardRect = document.querySelector('#slot-card-main .cm-card')?.getBoundingClientRect();

    const detailErr = document.querySelector('#slot-card-err .cm-detail-err');
    const detailErrStyle = detailErr ? getComputedStyle(detailErr) : null;
    const retryBtn = detailErr?.querySelector('button');
    const retryRect = retryBtn?.getBoundingClientRect();
    const errCardRect = document.querySelector('#slot-card-err .cm-card')?.getBoundingClientRect();

    const wideLink = document.querySelector('#slot-card-main .cm-panel-link-wide');
    const narrowLink = document.querySelector('#slot-card-main .cm-panel-link-narrow');

    return {
      bg: getComputedStyle(document.body).backgroundColor,
      docOverflow,
      surfaceOverflows,
      fonts: {
        panelHeader: fs('#slot-panel .cm-panel-title'),
        cardHeader: fs('#slot-card-main .cm-title'),
        bodyRow: fs('#slot-card-main .cm-call-label'),
        mutedMeta: fs('#slot-panel .cm-panel-sub'),
        pill: fs('#slot-card-main .cm-detail-pill'),
        panelGhostBtn: fs('#slot-panel .cm-drawer-head .cm-ghost-btn'),
        cardPanelLink: fs('#slot-card-main .cm-card-foot .cm-panel-link'),
      },
      collapsedLines,
      preClipDelta,
      cwdOverflow: cwdStyle?.overflow ?? null,
      cwdEllipsis: cwdStyle?.textOverflow ?? null,
      cwdFitsCard: Boolean(cwdRect && mainCardRect && cwdRect.right <= mainCardRect.right + 1),
      detailErrWrap: detailErrStyle?.overflowWrap ?? null,
      retryFitsCard: Boolean(retryRect && errCardRect && retryRect.right <= errCardRect.right + 1),
      wideDisplay: wideLink ? getComputedStyle(wideLink).display : null,
      narrowDisplay: narrowLink ? getComputedStyle(narrowLink).display : null,
      narrowWidth: narrowLink?.getBoundingClientRect().width ?? 0,
    };
  });

  const tag = `${viewport.width}x${viewport.height}/${theme}`;
  assert.ok(metrics.docOverflow <= 0, `[${tag}] Document horizontal overflow: ${metrics.docOverflow}px`);
  assert.deepEqual(metrics.surfaceOverflows, [], `[${tag}] Surface overflow detected`);

  // Typography hierarchy: header > body >= muted >= pills.
  assert.ok(
    metrics.fonts.panelHeader > metrics.fonts.bodyRow &&
      metrics.fonts.cardHeader > metrics.fonts.bodyRow &&
      metrics.fonts.bodyRow >= metrics.fonts.mutedMeta &&
      metrics.fonts.mutedMeta >= metrics.fonts.pill,
    `[${tag}] Font hierarchy violated: ${JSON.stringify(metrics.fonts)}`,
  );
  assert.equal(metrics.fonts.panelGhostBtn, 11, `[${tag}] Expected .cm-drawer-head .cm-ghost-btn 11px`);
  assert.equal(metrics.fonts.cardPanelLink, 11.5, `[${tag}] Expected .cm-panel-link 11.5px`);

  // No mid-glyph <pre> clipping + Expand shows all 40 lines.
  assert.equal(metrics.collapsedLines, 10, `[${tag}] Expected 10 lines in collapsed JSON preview`);
  assert.ok(
    metrics.preClipDelta <= 1,
    `[${tag}] Mid-glyph <pre> clipping detected (scrollHeight - clientHeight = ${metrics.preClipDelta})`,
  );
  await page.locator('#slot-card-main button', { hasText: 'Expand (40 lines)' }).click();
  const expandedLines =
    (await page.locator('#slot-card-main pre.cm-code-expanded').textContent())?.split('\n').length ?? 0;
  assert.equal(expandedLines, 40, `[${tag}] Expected 40 lines after Expand`);

  // Pill ellipsis & .cm-detail-err overflow-wrap.
  assert.equal(metrics.cwdOverflow, 'hidden', `[${tag}] .cm-detail-pill must set overflow: hidden`);
  assert.equal(metrics.cwdEllipsis, 'ellipsis', `[${tag}] .cm-detail-pill must set text-overflow: ellipsis`);
  assert.equal(metrics.cwdFitsCard, true, `[${tag}] Long cwd pill overflowed card bounds`);
  assert.equal(metrics.detailErrWrap, 'anywhere', `[${tag}] .cm-detail-err must set overflow-wrap: anywhere`);
  assert.equal(metrics.retryFitsCard, true, `[${tag}] Retry button pushed outside card by long error`);

  // Responsive @container link swap.
  if (viewport.width <= 440) {
    assert.equal(metrics.wideDisplay, 'none', `[${tag}] Wide panel link should hide at narrow width`);
    assert.notEqual(metrics.narrowDisplay, 'none', `[${tag}] Narrow Details link should show at narrow width`);
    assert.ok(metrics.narrowWidth > 0, `[${tag}] Narrow Details link should have non-zero width`);
  } else {
    assert.notEqual(metrics.wideDisplay, 'none', `[${tag}] Wide panel link should show at desktop width`);
    assert.equal(metrics.narrowDisplay, 'none', `[${tag}] Narrow Details link should hide at desktop width`);
  }

  return metrics.bg;
}

async function main() {
  const chromium = loadPlaywrightChromium();
  const { server, baseUrl, probes } = await startHarnessServer();
  let browser = null;

  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage();
    const consoleErrors = [];
    const pageErrors = [];

    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    const fixtures = makeFixtures();
    await seedPageHarness(page, fixtures);

    await assertInteractiveBehaviour(page, fixtures);
    await assertEvidence(browser, baseUrl, probes, fixtures);

    const desktopLightBg = await assertShowcaseViewportAndTheme(
      page,
      { width: 1280, height: 900 },
      'light',
    );
    const desktopDarkBg = await assertShowcaseViewportAndTheme(
      page,
      { width: 1280, height: 900 },
      'dark',
    );
    assert.notEqual(desktopLightBg, desktopDarkBg, 'Light and dark themes must apply distinct backgrounds');

    await assertShowcaseViewportAndTheme(page, { width: 375, height: 812 }, 'light');
    await assertShowcaseViewportAndTheme(page, { width: 375, height: 812 }, 'dark');

    assert.deepEqual(consoleErrors, [], `Browser console.error detected: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Uncaught pageerror detected: ${pageErrors.join('; ')}`);

    console.log(
      'PASS verify-ui: unstable useRpc, log-tick journal stability, bounded logs, Stop false/true, threadId prune, ActiveRunsBanner 1<->2 stability, inert focus, CSS cascade/overflow/typography at 1280x900 & 375x812 (light+dark), 0 console/page errors.',
    );
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

async function assertEvidence(browser, baseUrl, probes, fixtures) {
  const page = await browser.newPage();
  await page.goto(baseUrl);
  await seedPageHarness(page, fixtures);
  await page.evaluate(async () => {
    await fetch('/probe?control');
    const h = globalThis.__harness;
    h.app = {
      id: 'sample', uri: 'ui://example/view', name: 'Review draft', tools: ['action'],
      input: { count: 2 }, result: { content: [{ type: 'text', text: 'Ready' }] },
    };
    h.html = `<label>Draft <input></label><p></p><button>Navigate</button><script>
      const send = (method, id, params) => parent.postMessage({ jsonrpc: '2.0', method, id, params }, '*');
      addEventListener('message', ({ data, source }) => {
        if (source !== parent) return;
        if (data.id === 1) send('ui/notifications/initialized');
        if (data.method === 'ui/notifications/tool-input') document.querySelector('p').textContent = data.params.arguments.count;
        if (data.method === 'ui/notifications/tool-result') document.querySelector('p').textContent += data.params.content[0].text;
      });
      send('ui/initialize', 1, {});
      document.querySelector('button').onclick = () => { location.href = '${location.origin}/probe?app'; };
    </script>`;
    h.revision = 1;
    const run = h.runsById.get('run_live');
    run.extras = {
      apps: [{ id: h.app.id }], delta: [],
      files: [{ branch: 'workspace', path: 'example.ts', added: 1, removed: 1, partial: false, revision: 1 }],
    };
    h.mount('evidence');
  });
  const inner = selector => page.frameLocator(selector + ' iframe').frameLocator('iframe');
  const inline = inner('.ea-deck');
  await inline.getByText('2Ready').waitFor();
  await inline.getByRole('textbox').fill('Keep draft');
  await page.getByText('Pop out', { exact: true }).click();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Return');
  const popped = inner('.ea-panel');
  assert.equal(await popped.getByRole('textbox').inputValue(), 'Keep draft');
  await popped.getByRole('textbox').press('Escape');
  await page.getByText('Pop out', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Pop out');
  assert.equal(await inline.getByRole('textbox').inputValue(), 'Keep draft');
  const counts = () => page.evaluate(() => globalThis.__harness.rpcCounts);
  assert.equal((await counts()).runPatch ?? 0, 0);
  const file = page.locator('.cm-files button');
  await file.click();
  const patch = page.getByRole('region', { name: 'example.ts patch' });
  await patch.getByText('+revision 1').waitFor();
  assert.equal(await file.getAttribute('aria-controls'), await patch.getAttribute('id'));
  const update = revision => page.evaluate(value => {
    const h = globalThis.__harness;
    h.runsById.get('run_live').extras.files[0].revision = h.revision = value;
    h.emitRealtime('bb-codemode-changed', { runId: 'run_live' });
  }, revision);
  await update(1);
  await page.waitForTimeout(1100);
  assert.equal((await counts()).runPatch, 1);
  assert.equal((await counts()).runApps, 1);
  await update(2);
  await patch.getByText('+revision 2').waitFor();
  assert.equal((await counts()).runPatch, 2);
  const blocked = page.waitForEvent('console', message => message.text().includes("frame-src 'none'"));
  await inline.getByRole('button', { name: 'Navigate' }).press('Enter');
  await blocked;
  assert.deepEqual(probes, ['?control']);
  assert.equal((await counts()).appRequest, 1);
  await page.close();
  console.log('PASS app handshake, input before result, panel draft and focus, lazy patches, blocked frame navigation');
}

await main();
