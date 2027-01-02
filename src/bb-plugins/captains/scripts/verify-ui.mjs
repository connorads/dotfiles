import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_JS = path.join(PLUGIN_ROOT, 'dist', 'app.js');
const DIST_CSS = path.join(PLUGIN_ROOT, 'dist', 'app.css');
const OUT_DIR = process.env.VERIFY_OUT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'captains-ui-'));
fs.mkdirSync(OUT_DIR, { recursive: true });

function resolveBbCss() {
  if (process.env.BB_CSS_PATH && fs.existsSync(process.env.BB_CSS_PATH)) return process.env.BB_CSS_PATH;
  const dir = '/Applications/BB.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/app/dist/assets';
  if (fs.existsSync(dir)) {
    const hit = fs.readdirSync(dir).find(f => /^index-.*\.css$/.test(f));
    if (hit) return path.join(dir, hit);
  }
  throw new Error('Could not find BB shipped stylesheet. Set BB_CSS_PATH to BB app/dist/assets/index-*.css.');
}

function resolveChromium() {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (fs.existsSync(cache)) {
    const dirs = fs.readdirSync(cache).filter(d => d.startsWith('chromium_headless_shell-')).sort().reverse();
    for (const d of dirs) {
      for (const sub of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64']) {
        const bin = path.join(cache, d, sub, 'chrome-headless-shell');
        if (fs.existsSync(bin)) return bin;
      }
    }
  }
  throw new Error('Could not locate Playwright headless Chromium. Set CHROMIUM_PATH.');
}

function loadPlaywright() {
  const pwBin = fs.realpathSync(execFileSync('mise', ['which', 'playwright'], { encoding: 'utf8', cwd: os.homedir() }).trim());
  return createRequire(import.meta.url)(path.resolve(path.dirname(pwBin), '..', 'playwright'));
}

function buildReactVendor() {
  const req = createRequire(path.join(PLUGIN_ROOT, 'package.json'));
  const pkgDir = name => path.dirname(req.resolve(`${name}/package.json`));
  const reactDir = pkgDir('react');
  const rdomDir = pkgDir('react-dom');
  const rdomReq = createRequire(path.join(rdomDir, 'package.json'));
  const schedDir = path.dirname(rdomReq.resolve('scheduler/package.json'));
  const reactPath = path.join(reactDir, 'cjs', 'react.production.js');
  const jsxPath = path.join(reactDir, 'cjs', 'react-jsx-runtime.production.js');
  const rdomPath = path.join(rdomDir, 'cjs', 'react-dom.production.js');
  const rdomClientPath = path.join(rdomDir, 'cjs', 'react-dom-client.production.js');
  const schedPath = path.join(schedDir, 'cjs', 'scheduler.production.js');
  const wrap = (id, file) => `"${id}": (exports, module, require) => {\n${fs.readFileSync(file, 'utf8')}\n}`;
  return `(() => {
    const mods = {
      ${wrap('react', reactPath)},
      ${wrap('react/jsx-runtime', jsxPath)},
      ${wrap('scheduler', schedPath)},
      ${wrap('react-dom', rdomPath)},
      ${wrap('react-dom/client', rdomClientPath)}
    };
    const cache = {};
    const req = id => {
      if (cache[id]) return cache[id].exports;
      const m = (cache[id] = { exports: {} });
      mods[id](m.exports, m, req);
      return m.exports;
    };
    globalThis.__vendorReact = { React: req('react'), jsxRuntime: req('react/jsx-runtime'), ReactDOMClient: req('react-dom/client') };
  })();`;
}

function verifyCssClassHygiene() {
  const tsx = fs.readFileSync(path.join(PLUGIN_ROOT, 'app.tsx'), 'utf8');
  const css = fs.readFileSync(path.join(PLUGIN_ROOT, 'app.css'), 'utf8');
  const tsxClasses = new Set([...tsx.matchAll(/cap-[a-z0-9-]+/g)].map(m => m[0]).filter(c => !/^cap_[0-9a-f]/.test(c)));
  const cssClasses = new Set([...css.matchAll(/\.(cap-[a-z0-9-]+)/g)].map(m => m[1]));
  const missingInCss = [...tsxClasses].filter(c => !cssClasses.has(c));
  const unusedInTsx = [...cssClasses].filter(c => !tsxClasses.has(c));
  assert.deepEqual(missingInCss, [], `Classes used in app.tsx with no CSS rule: ${missingInCss.join(', ')}`);
  assert.deepEqual(unusedInTsx, [], `CSS classes in app.css with no user in app.tsx: ${unusedInTsx.join(', ')}`);
}

const harnessJs = `
const { React, jsxRuntime, ReactDOMClient } = globalThis.__vendorReact;
const h = React.createElement;
const paths = {
  ChevronDown: 'm6 9 6 6 6-6',
  ChevronUp: 'm18 15-6-6-6 6',
  ChevronLeft: 'm15 18-6-6 6-6',
  ChevronRight: 'm9 18 6-6-6-6',
  Explore: 'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm3.5 6.5-2 5-5 2 2-5 5-2Z',
  Check: 'M20 6 9 17l-5-5',
};
const Icon = ({ name, className, fallback, ...rest }) =>
  h('svg', { ...rest, className, viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: paths[name] || 'M4 4h16v16H4z' }));

const now = Date.now();
const opt = (id, label, extra = {}) => ({
  id, label, follows: 'Runs ' + label.toLowerCase() + '.', recommended: false, danger: false, declines: false,
  effectKind: 'reply', effectSummary: null, ...extra,
});
const dec = (id, extra = {}) => ({
  id, revision: 1, status: 'open', author: 'captain', workKey: 'auth-pr', prUrl: null,
  title: 'Merge PR #42 into main?',
  summary: 'All 36 tests pass and maintainer review is addressed.',
  recommendation: 'Merge PR #42 at a1b2c3d.',
  proof: 'Ran pnpm test (36/36 passed) and pnpm typecheck (0 errors).',
  risks: 'Touches session cookie expiry handling.',
  changeFacts: {
    repo: 'acme/web', prNumber: 42, prUrl: 'https://github.com/acme/web/pull/42',
    prDiffUrl: 'https://github.com/acme/web/pull/42/files', prState: 'watching',
    prIsDraft: false, prChecksStatus: 'passing', prMergeable: 'mergeable',
    prHeadSha: 'a1b2c3d4e5f6', expectedHeadSha: 'a1b2c3d4e5f6', shaMatches: true,
    doneWhen: 'Auth refresh tests pass on main',
  },
  options: [
    opt('merge', 'Merge PR', { recommended: true, effectKind: 'merge_pr', effectSummary: 'Merges acme/web #42 at a1b2c3d' }),
    opt('changes', 'Request changes', { follows: 'Sends follow-up instructions to crew.' }),
    opt('stop', 'Stop worker', { danger: true, effectKind: 'stop_work', effectSummary: 'Stops auth-pr immediately' }),
  ],
  answeredOptionId: null, answeredNote: null, answeredAt: null, createdAt: now, updatedAt: now, ...extra,
});
const radioDec = dec('d_radio', {
  workKey: 'cache', title: 'Choose cache eviction policy?',
  summary: 'Four strategies meet latency targets with different memory profiles.',
  changeFacts: null,
  options: [
    opt('lru', 'LRU (128 MB)', { recommended: true, follows: 'Evicts least recently used keys.' }),
    opt('lfu', 'LFU (128 MB)', { follows: 'Favours hot endpoints over bursts.' }),
    opt('ttl', 'Fixed 15m TTL', { follows: 'Simplest mental model, higher cold misses.' }),
    opt('none', 'Skip caching', { declines: true, follows: 'Keeps current direct SQLite reads.' }),
  ],
});

globalThis.rpcLog = [];
globalThis.composerFocused = 0;
const makeBridge = mode => ({
  id: 'cap_0123456789ab', threadId: 'thr_c', title: 'Release Captain', statusLine: 'Waiting on PR #42',
  demoted: false, maxCrew: 6, liveCrewCount: 2, needsYouCount: 2, viewerRole: 'captain', viewerWorkKey: null,
  sharedModel: 'claude-opus-5.6',
  items: mode === 'panel-settled' ? [
    {
      key: 'docs', title: 'Audit README surfaces', doneWhen: 'README matches current UI', isolation: 'reuse',
      baseBranch: null, threadId: 'thr_w1', threadState: 'idle', workState: 'settled', standing: 'ready',
      bucket: 'done', needsYou: false, quietMs: null, lastSummary: 'README matches the current plugin surfaces with Goals and Worker Bar removed.',
      proof: 'Verified README.md', lastError: null, reviewRounds: 0, prState: 'none',
      prUrl: null, prNumber: null, prHeadSha: null, prIsDraft: false, prChecksStatus: 'unknown', prMergeable: 'unknown',
      provider: { id: 'acp-antigravity', name: 'Gemini', logoUrl: null, glyph: null }, model: 'Gemini Neon',
      reasoning: 'high', account: null, createdAt: now - 300_000, updatedAt: now - 180_000,
    },
    {
      key: 'scripts', title: 'Audit package scripts', doneWhen: 'All 4 scripts verified', isolation: 'reuse',
      baseBranch: null, threadId: 'thr_w2', threadState: 'idle', workState: 'settled', standing: 'ready',
      bucket: 'done', needsYou: false, quietMs: null, lastSummary: 'package.json defines test, typecheck, build, and verify:ui scripts cleanly.',
      proof: 'Verified package.json', lastError: null, reviewRounds: 0, prState: 'none',
      prUrl: null, prNumber: null, prHeadSha: null, prIsDraft: false, prChecksStatus: 'unknown', prMergeable: 'unknown',
      provider: { id: 'acp-antigravity', name: 'Gemini', logoUrl: null, glyph: null }, model: 'Gemini Neon',
      reasoning: 'high', account: null, createdAt: now - 360_000, updatedAt: now - 240_000,
    },
  ] : [
    {
      key: 'auth-pr', title: 'Fix auth token refresh', doneWhen: 'Auth tests pass', isolation: 'worktree',
      baseBranch: 'main', threadId: 'thr_w1', threadState: 'idle', workState: 'reported', standing: 'needs',
      bucket: 'attention', needsYou: true, quietMs: null, lastSummary: 'Opened PR #42, checks green.',
      proof: '36/36 tests pass', lastError: null, reviewRounds: 1, prState: 'watching',
      prUrl: 'https://github.com/acme/web/pull/42', prNumber: 42, prHeadSha: 'a1b2c3d4e5f6',
      prIsDraft: false, prChecksStatus: 'passing', prMergeable: 'mergeable',
      provider: { id: 'claude', name: 'Claude', logoUrl: null, glyph: null }, model: 'claude-opus-5.6',
      reasoning: 'high', account: null, createdAt: now - 600_000, updatedAt: now - 120_000,
    },
    {
      key: 'docs', title: 'Update changelog', doneWhen: 'CHANGELOG updated', isolation: 'worktree',
      baseBranch: 'main', threadId: 'thr_w2', threadState: 'active', workState: 'open', standing: 'working',
      bucket: 'in_progress', needsYou: false, quietMs: null, lastSummary: 'Drafting release notes.',
      proof: null, lastError: null, reviewRounds: 0, prState: 'none', prUrl: null, prNumber: null,
      prHeadSha: null, prIsDraft: false, prChecksStatus: 'unknown', prMergeable: 'unknown',
      provider: { id: 'claude', name: 'Claude', logoUrl: null, glyph: null }, model: 'claude-opus-5.6',
      reasoning: null, account: null, createdAt: now - 300_000, updatedAt: now - 30_000,
    },
  ],
  decisions: mode === 'radio'
    ? [radioDec]
    : mode === 'panel-settled'
      ? [
          { ...dec('d_done1', { workKey: 'docs', title: 'Pick next cleanup target?', status: 'answered', answeredOptionId: 'pr-test', answeredAt: now - 240_000, changeFacts: null, options: [opt('pr-test', 'Test real PR watch')] }) },
          { ...dec('d_done2', { workKey: 'scripts', title: 'Add verify:ui to CI workflow?', status: 'answered', answeredOptionId: 'keep', answeredAt: now - 240_000, changeFacts: null, options: [opt('keep', 'Keep local only', { effectKind: 'settle_work' })] }) },
        ]
      : [dec('d1'), dec('d2', { workKey: 'readme', title: 'Apply CREW.md update?', changeFacts: null, options: [opt('approve', 'Apply update', { recommended: true, effectKind: 'apply_rule', effectSummary: 'Updates crew instructions' }), opt('keep', 'Keep current', { declines: true })] })],
  interactions: [], interactionsError: null,
  recentEffects: mode === 'panel-settled'
    ? [{ id: 'eff_1', decisionId: 'd_done2', workKey: 'scripts', kind: 'settle_work', state: 'succeeded', error: null, updatedAt: now - 240_000 }]
    : [],
  rulesCaptain: 'Default captain rules', rulesCrew: 'Default crew rules', rulesRevision: 1,
  memory: '- Use pnpm test', memoryRevision: 1, memoryMaxChars: 12000,
});

const mode = new URLSearchParams(location.search).get('m') || 'cmp';
let activeBridge = makeBridge(mode);
const rpc = {
  call: (method, input) => {
    globalThis.rpcLog.push([method, input]);
    if (method.startsWith('bridge')) return Promise.resolve({ bridge: structuredClone(activeBridge) });
    if (method === 'answerDecision') {
      activeBridge = { ...activeBridge, decisions: activeBridge.decisions.map(d => d.id === input.decisionId ? { ...d, status: 'answered', answeredOptionId: input.optionId } : d) };
    }
    return Promise.resolve({ ok: true, text: 'ok' });
  },
};
const sdk = {
  definePluginApp: setup => setup,
  experimental_Icon: Icon,
  experimental_ProviderIcon: Icon,
  experimental_useAppPanel: () => ({ openTab() {}, toggleTab() {} }),
  Markdown: ({ content, className }) => h('div', { className }, content),
  ThreadChat: () => null,
  useBbNavigate: () => ({ toThread() {} }),
  useComposer: () => ({ scope: { kind: 'thread', threadId: 'thr_c' }, focus() { globalThis.composerFocused += 1; } }),
  useRealtime() {},
  useRpc: () => rpc,
};
globalThis.__bbPluginRuntime = { react: React, jsxRuntime, pluginSdkApp: new Proxy(sdk, { get: (t, k) => (k in t ? t[k] : () => null) }) };

const NativeBtn = ({ variant = 'default', cls = '', children }) =>
  h('button', {
    type: 'button',
    className: 'inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium transition-colors h-8 px-3 text-xs '
      + ({ default: 'bg-foreground text-background', outline: 'border border-input bg-transparent text-foreground', ghost: 'hover:bg-state-hover text-foreground' })[variant]
      + ' ' + cls,
  }, children);

const NativeApproval = () =>
  h('section', { id: 'native', className: 'mb-2 flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-surface-recessed text-xs text-muted-foreground' },
    h('div', { className: 'flex min-h-9 shrink-0 items-center gap-2 pl-3 pr-1.5 border-b border-border-hairline py-1.5' },
      h('span', { className: 'flex min-h-7 min-w-0 flex-1 items-center gap-2' },
        h('span', { className: 'size-2 shrink-0 rounded-full ring-[3px] bg-attention ring-surface-attention' }),
        h('span', { className: 'text-xs font-medium text-foreground nlabel' }, 'Approval needed'),
      ),
      h('button', { type: 'button', className: 'flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground' }, h(Icon, { name: 'ChevronUp' })),
    ),
    h('div', { className: 'px-3 pb-3 pt-2.5' },
      h('h3', { className: 'text-xs font-medium text-foreground ntitle' }, 'Do you want to run this command?'),
      h('div', { className: 'mt-2 overflow-hidden rounded-lg border border-border bg-card' }, h('pre', { className: 'px-3 py-2 font-mono text-xs text-foreground' }, '$ pnpm test')),
      h('div', { className: 'mt-3 flex flex-wrap items-center gap-2' },
        h(NativeBtn, { variant: 'ghost', cls: 'mr-auto nghost' }, 'Deny'),
        h(NativeBtn, { variant: 'outline', cls: 'noutline' }, 'Allow for session'),
        h(NativeBtn, { variant: 'default', cls: 'nprim' }, 'Allow once'),
      ),
    ),
  );

import('/app.js').then(mod => {
  let Banner, Panel;
  mod.default({
    composer: { customize(c) { Banner = c.banners[0].component; } },
    slots: new Proxy({}, { get: (_, k) => s => { if (k === 'experimental_tab') Panel = s.component; } }),
    commands: { register() {} },
    experimental_threadHeaderActions() {},
  });
  const lab = t => h('p', { className: 'text-xs text-subtle-foreground mb-1 mt-3' }, t);
  const composer = h('textarea', { id: 'composer', className: 'w-full rounded-lg border border-border bg-surface-raised p-3 text-xs', rows: 2, placeholder: 'Message Captain…' });
  const root = ReactDOMClient.createRoot(document.getElementById('app'));
  if (mode === 'panel' || mode === 'panel-settled') {
    root.render(h('div', { style: { height: 640, width: 400, border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' } }, h(Panel, { threadId: 'thr_c' })));
  } else if (mode === 'cmp') {
    root.render(h('div', null, lab('CAPTAINS (rebuilt native anatomy)'), h('div', { id: 'cap' }, h(Banner)), lab('NATIVE BB 0.52.0 approval reference'), h(NativeApproval)));
  } else {
    root.render(h('div', { style: { position: 'fixed', bottom: 12, left: 12, right: 12 } }, h('div', { id: 'cap' }, h(Banner)), composer));
  }
  setTimeout(() => { globalThis.ready = true; }, 120);
});
`;

verifyCssClassHygiene();

const bbCss = fs.readFileSync(resolveBbCss());
const vendorJs = buildReactVendor();
const files = {
  '/bb.css': ['text/css', bbCss],
  '/app.css': ['text/css', fs.readFileSync(DIST_CSS)],
  '/app.js': ['text/javascript', fs.readFileSync(DIST_JS)],
  '/vendor.js': ['text/javascript', vendorJs],
  '/harness.js': ['text/javascript', harnessJs],
};
const html = theme =>
  `<!doctype html><html class="${theme}"><meta charset="utf-8"><link rel="stylesheet" href="/bb.css"><link rel="stylesheet" href="/app.css"><body style="margin:0;padding:12px;background:var(--background);overflow:auto"><div id="app"></div><script src="/vendor.js"></script><script type="module" src="/harness.js"></script></html>`;

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const hit = files[u.pathname];
  if (hit) { res.writeHead(200, { 'content-type': hit[0] }); res.end(hit[1]); return; }
  if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html(u.searchParams.get('t') || 'dark')); return; }
  res.writeHead(404); res.end();
}).listen(0, '127.0.0.1');

await new Promise(r => srv.on('listening', r));
const base = `http://127.0.0.1:${srv.address().port}`;
const pw = loadPlaywright();
const browser = await pw.chromium.launch({ executablePath: resolveChromium() });

try {
  // 1. Parity & layout checks across dark 728, light 728, dark 360
  for (const { theme, width } of [
    { theme: 'dark', width: 728 },
    { theme: 'light', width: 728 },
    { theme: 'dark', width: 360 },
  ]) {
    const page = await browser.newPage({ viewport: { width: width + 24, height: 640 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/?m=cmp&t=${theme}`);
    await page.waitForFunction(() => globalThis.ready, null, { timeout: 10_000 });
    await page.screenshot({ path: path.join(OUT_DIR, `cmp-${theme}-${width}.png`), fullPage: true });
    assert.deepEqual(errors, [], `Page errors on ${theme} ${width}: ${errors.join('; ')}`);

    const m = await page.evaluate(() => {
      const read = sel => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          h: Math.round(r.height), x: Math.round(r.x), fontSize: s.fontSize, fontWeight: s.fontWeight,
          bg: s.backgroundColor, radius: s.borderRadius, padding: s.padding, cursor: s.cursor,
        };
      };
      const sizes = new Set(
        [...document.querySelectorAll('#cap .cap-needs-banner *:not(code):not(pre):not(svg):not(path)')]
          .filter(el => el.textContent?.trim() && getComputedStyle(el).position !== 'absolute')
          .map(el => getComputedStyle(el).fontSize),
      );
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        sizes: [...sizes],
        capCard: read('#cap .cap-needs-banner'),
        natCard: read('#native'),
        capHead: read('#cap .cap-needs-head'),
        capTitle: read('#cap .cap-decision-title'),
        natTitle: read('#native .ntitle'),
        capPrim: read('#cap .cap-btn[data-variant="primary"]'),
        natPrim: read('#native .nprim'),
        capGhost: read('#cap .cap-btn[data-variant="ghost"]'),
        natGhost: read('#native .nghost'),
        capOut: read('#cap .cap-btn[data-variant="secondary"]'),
        natOut: read('#native .noutline'),
      };
    });

    assert.equal(m.overflow, 0, `Horizontal overflow on ${theme} ${width}: ${m.overflow}px`);
    assert.deepEqual(m.sizes, ['12px'], `Expected single 12px type scale inside card, got: ${m.sizes.join(', ')}`);
    assert.equal(m.capCard.bg, m.natCard.bg, `Card surface mismatch on ${theme}`);
    assert.equal(m.capTitle.fontSize, m.natTitle.fontSize);
    assert.equal(m.capTitle.fontWeight, m.natTitle.fontWeight);
    assert.equal(m.capPrim.fontSize, m.natPrim.fontSize);
    assert.equal(m.capPrim.fontWeight, m.natPrim.fontWeight);
    assert.equal(m.capPrim.h, m.natPrim.h);
    assert.equal(m.capPrim.padding, m.natPrim.padding);
    assert.equal(m.capPrim.cursor, 'pointer');
    assert.equal(m.capGhost.bg, m.natGhost.bg);
    assert.equal(m.capOut.h, m.natOut.h);
    assert.ok(m.capHead.h >= 40, `Header height too short: ${m.capHead.h}`);
    assert.ok(m.capGhost.x < m.capPrim.x, 'Decline/destructive ghost must sit left of primary');
    await page.close();
  }

  // 2. Interactive behaviour checks (0px footer shift, safe confirm, Escape, note visibility, wrapping pager)
  const page = await browser.newPage({ viewport: { width: 752, height: 640 }, deviceScaleFactor: 2 });
  await page.goto(`${base}/?m=live&t=dark`);
  await page.waitForFunction(() => globalThis.ready, null, { timeout: 10_000 });
  const footerBottom = () => page.evaluate(() => Math.round(document.querySelector('.cap-decision-footer').getBoundingClientRect().bottom));

  const restBottom = await footerBottom();
  await page.getByRole('button', { name: 'Details' }).click();
  assert.equal(await footerBottom(), restBottom, 'Footer moved when opening Details');
  await page.screenshot({ path: path.join(OUT_DIR, 'details-open.png') });

  await page.locator('.cap-drawer input[type="text"]').fill('ship carefully');
  assert.equal(await footerBottom(), restBottom, 'Footer moved when typing note');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => globalThis.rpcLog.filter(x => x[0] === 'answerDecision').length), 0, 'Enter inside note must not submit');
  assert.ok(await page.getByRole('button', { name: 'Merge PR with note' }).isVisible(), 'Primary button must reflect active note');
  // Clicking Details with non-empty note keeps note visible
  await page.getByRole('button', { name: 'Details' }).click();
  assert.ok(await page.locator('.cap-drawer input[type="text"]').isVisible(), 'Non-empty note must never be hidden');
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByRole('button', { name: 'Details' }).click();

  // Arm Stop worker -> 0px footer shift, safe Cancel focused, second click at SAME coordinates does NOT fire stop!
  const stopBtn = page.getByRole('button', { name: 'Stop worker' });
  const box = await stopBtn.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(await footerBottom(), restBottom, 'Footer moved when arming Stop worker');
  await page.screenshot({ path: path.join(OUT_DIR, 'armed-confirm.png') });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Cancel', 'Confirm must focus safe Cancel button');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  assert.equal(await page.evaluate(() => globalThis.rpcLog.filter(x => x[0] === 'answerDecision').length), 0, 'Second click at old coordinates must not confirm');

  // Escape disarms and keeps focus off body
  await page.keyboard.press('Escape');
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', 'Focus fell to body after Escape');

  // Paging wraps cleanly without disabling clicked chevron
  await page.getByRole('button', { name: 'Next request' }).click();
  assert.match(await page.locator('.cap-decision-title').textContent(), /CREW\.md/);
  await page.getByRole('button', { name: 'Next request' }).click();
  assert.match(await page.locator('.cap-decision-title').textContent(), /Merge PR #42/);
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', 'Focus fell to body after paging');
  await page.close();

  // 3. 4+ option radio layout & 400px panel screenshots
  for (const { name, query, vp } of [
    { name: 'radio-4opt.png', query: '?m=radio&t=dark', vp: { width: 752, height: 500 } },
    { name: 'panel-400.png', query: '?m=panel&t=dark', vp: { width: 424, height: 664 } },
    { name: 'panel-settled.png', query: '?m=panel-settled&t=dark', vp: { width: 424, height: 664 } },
  ]) {
    const p = await browser.newPage({ viewport: vp, deviceScaleFactor: 2 });
    await p.goto(`${base}/${query}`);
    await p.waitForFunction(() => globalThis.ready, null, { timeout: 10_000 });
    if (name === 'panel-settled.png') {
      await p.getByRole('button', { name: /Resolved/ }).click();
    }
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.equal(overflow, 0, `Overflow on ${name}: ${overflow}px`);
    await p.screenshot({ path: path.join(OUT_DIR, name), fullPage: true });
    await p.close();
  }

  console.log(JSON.stringify({ ok: true, outDir: OUT_DIR }));
} finally {
  await browser.close();
  srv.close();
}
