import { test } from 'node:test';
import assert from 'node:assert/strict';
import { developmentServices, enrichServiceThreads, serviceThreadEvidence, parseProcessTimes, parseLsofFields, identityRefusal } from './services.ts';

const times = parseProcessTimes(' 100 Sun Nov  8 12:00:00 2026 03:20:01\n 101 Sun Nov  8 12:00:01 2026 03:20:00');
const procs = [
  { pid: 100, ppid: 1, command: 'node /work/demo/node_modules/.bin/vite --host 127.0.0.1' },
  { pid: 101, ppid: 100, command: '/work/demo/workerd serve' },
  { pid: 200, ppid: 1, command: 'node /work/demo/node_modules/.bin/vite' },
  { pid: 300, ppid: 1, command: 'node important-service.js' },
];

test('keeps independent servers separate and counts a worker only once', () => {
  const groups = developmentServices(procs, [], { footprints: new Map([[100, 100], [101, 200]]), times, directories: new Map(), listeners: new Map() });
  assert.deepEqual(groups.map(g => [g.rootPid, g.processes.map(p => p.pid), g.mb]), [[100, [100, 101], 300], [200, [200], 0]]);
  assert.equal(groups[0]!.evidence, 'Parent exited; owner unknown');
});

test('protects development processes belonging to active provider infrastructure', () => {
  const groups = developmentServices(procs, [{ rootPid: 100, threadId: 'thr_demo', pids: [100, 101] }], { footprints: new Map(), times, directories: new Map(), listeners: new Map() });
  assert.equal(groups[0]!.processes[0]!.owner, 'thread');
  assert.equal(groups[0]!.evidence, 'Owned by a BB provider');
});

test('reads macOS start times and multi-day elapsed times', () => {
  assert.deepEqual(parseProcessTimes(' 10 Sun Nov  8 12:00:00 2026 12-03:04:05').get(10),
    { started: 'Sun Nov 8 12:00:00 2026', ageSec: 1047845 });
});

test('reads listener and cwd fields without conflating PIDs', () => {
  assert.deepEqual([...parseLsofFields('p100\nfcwd\nn/work/demo\np200\nf4\nn127.0.0.1:5180\nf5\nn[::1]:5180\n')],
    [[100, ['/work/demo']], [200, ['127.0.0.1:5180', '[::1]:5180']]]);
});

test('a recycled PID with the same command is refused when its start time changes', () => {
  assert.match(identityRefusal('Sun Nov 8 12:00:00 2026', 'Sun Nov 8 13:00:00 2026') ?? '', /changed/);
  assert.match(identityRefusal(null, 'Sun Nov 8 12:00:00 2026') ?? '', /verify/);
  assert.equal(identityRefusal('same', 'same'), null);
});

test('headless automation appears without a listening port; desktop browsers do not', () => {
  const groups = developmentServices([
    { pid: 400, ppid: 1, command: '/cache/ms-playwright/chromium/chrome --headless' },
    { pid: 401, ppid: 1, command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  ], [], { footprints: new Map(), times: new Map(), directories: new Map(), listeners: new Map() });
  assert.deepEqual(groups.map(g => g.rootPid), [400]);
});

test('thread attribution uses the root first, then a member, and remains unknown without either', () => {
  const options = { footprints: new Map(), times, directories: new Map(), listeners: new Map() };
  const ids = new Map([[100, 'thr_demo1'], [101, 'thr_demo2']]);
  const groups = developmentServices(procs, [], { ...options, threadIds: ids });
  assert.equal(groups[0]!.threadId, 'thr_demo1');
  assert.equal(groups[0]!.evidence, 'Thread identified by BB_THREAD_ID');
  assert.equal(groups[0]!.threadStatus, null);
  assert.equal(groups[1]!.threadId, undefined);
  ids.delete(100);
  assert.equal(developmentServices(procs, [], { ...options, threadIds: ids })[0]!.threadId, 'thr_demo2');
});

test('thread lookups are unique, fail soft and rank archived services above larger unknown services', async () => {
  const groups = developmentServices(procs, [], { footprints: new Map([[200, 500]]), times, directories: new Map(), listeners: new Map() });
  const archived = { ...groups.find(g => g.rootPid === 100)!, threadId: 'thr_demo1' };
  const active = { ...archived, rootPid: 400, threadId: 'thr_demo2' };
  const missing = { ...archived, rootPid: 500, threadId: 'thr_demo3' };
  const calls: string[] = [];
  const result = await enrichServiceThreads([groups[0]!, archived, { ...archived, rootPid: 300 }, active, missing], async id => {
    calls.push(id);
    if (id === missing.threadId) throw new Error('missing');
    return { archivedAt: id === archived.threadId ? 123 : null, deletedAt: null, title: id === archived.threadId ? 'Demo server' : 'Working server' };
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(result.slice(0, 2).map(g => g.rootPid), [100, 300]);
  assert.equal(serviceThreadEvidence(result[0]!), 'From archived thread: Demo server');
  assert.equal(serviceThreadEvidence(result.find(g => g.rootPid === 400)!), 'From active thread: Working server');
  assert.equal(result.find(g => g.rootPid === 500)!.threadStatus, null);
  assert.equal(serviceThreadEvidence(result.find(g => g.rootPid === 500)!), null);
  assert.equal(serviceThreadEvidence(groups[0]!), null);
});

test('soft deletion counts as archived and a missing title uses the thread ID', async () => {
  const [service] = developmentServices(procs, [], { footprints: new Map(), times, directories: new Map(), listeners: new Map(),
    threadIds: new Map([[100, 'thr_demo1']]) });
  const [result] = await enrichServiceThreads([service!], async () => ({ archivedAt: null, deletedAt: 123, title: null }));
  assert.equal(result!.threadStatus, 'archived');
  assert.equal(serviceThreadEvidence(result!), 'From archived thread: thr_demo1');
});

test('Astro dev and preview are services, while unrelated commands stay out', () => {
  const commands = ['node /work/demo/node_modules/.bin/astro dev', 'node /work/demo/node_modules/astro/astro.js preview',
    'astro build', 'echo astro dev', '/bin/zsh -c astro dev'];
  const groups = developmentServices(commands.map((command, i) => ({ pid: 600 + i, ppid: 1, command })), [],
    { footprints: new Map(), times, directories: new Map(), listeners: new Map() });
  assert.deepEqual(groups.map(g => [g.rootPid, g.name]), [[600, 'Astro'], [601, 'Astro']]);
});

test('service matchers anchor executables and ignore path or argument mentions', () => {
  const commands = [
    'python /Users/me/git/vite/train.py',
    'tail -f /tmp/vite/log',
    'python /Users/me/git/next/eval.py --mode start',
    'rg http.server src/',
    'python notes.py --doc http.server',
    'python /Users/me/git/wrangler/check.py',
    'rg ms-playwright src/',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome /tmp/ms-playwright/',
    'python3 -u -m http.server 4188 --bind 127.0.0.1',
    '/Users/me/Library/Caches/ms-playwright/chromium-1148/chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'node --max-old-space-size=4096 /work/node_modules/.bin/next dev',
    'node /work/node_modules/.bin/wrangler dev',
  ];
  const groups = developmentServices(commands.map((command, i) => ({ pid: 700 + i, ppid: 1, command })), [],
    { footprints: new Map(), times, directories: new Map(), listeners: new Map() });
  assert.deepEqual(groups.map(g => [g.rootPid, g.name]), [
    [708, 'Python server'],
    [709, 'Browser automation'],
    [710, 'Next.js'],
    [711, 'Worker'],
  ]);
});
