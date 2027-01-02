#!/usr/bin/env node
/**
 * Silent weekly watcher for BB SDK frictions.
 *
 * Exits 0 with no stdout (a silent skipped tick in BB automations) when:
 * - the previously spawned triage thread is still open (unarchived and undeleted)
 * - no new signal fired since the last saved snapshot
 *
 * Spawns one triage thread using `personal/bb-friction-triage` when:
 * - a tracked get-bb/bb issue closes
 * - an open tracked issue gains `partial-repro` or a non-self comment
 * - the installed BB version changes
 * - a new unfiled `daily` or `weekly` friction appears
 * - entries exceed --stale-days (subject to --stale-cooldown-days)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECK_SCRIPT = path.resolve(__dirname, 'check-frictions.mjs');
const DEFAULT_FRICTIONS = path.resolve(__dirname, '../docs/sdk-frictions.md');
const DEFAULT_STATE = path.join(os.homedir(), '.local/state/bb-frictions-watch.json');
const TITLE = 'Weekly BB friction triage';
const SELF_GITHUB_AUTHOR = 'connorads';
const GRAPHQL_BATCH_SIZE = 35;

export function extractTrackedIssues(entries) {
  const byNumber = new Map();
  for (const entry of entries) {
    const matches = entry.upstream.matchAll(/github\.com\/get-bb\/bb\/issues\/(\d+)/g);
    for (const m of matches) {
      const num = Number(m[1]);
      if (!byNumber.has(num)) byNumber.set(num, []);
      byNumber.get(num).push(entry.title);
    }
  }
  const numbers = [...byNumber.keys()].sort((a, b) => a - b);
  return { numbers, byNumber };
}

export function computeFrictionSignals(
  prevState,
  snapshot,
  {
    nowMs = Date.now(),
    staleCooldownDays = 14,
    selfAuthor = SELF_GITHUB_AUTHOR,
  } = {},
) {
  const prevIssues = prevState?.issues ?? {};
  const prevUnfiled = new Set(prevState?.unfiledHighImpactTitles ?? []);
  const signals = [];

  const closedIssues = [];
  const partialRepros = [];
  const newComments = [];

  for (const [numStr, cur] of Object.entries(snapshot.issues)) {
    const prev = prevIssues[numStr];
    const num = Number(numStr);
    const titles = snapshot.issueTitlesByNumber?.[numStr] ?? [];

    if (cur.state === 'CLOSED' && prev && prev.state !== 'CLOSED') {
      closedIssues.push({ number: num, title: cur.title, entryTitles: titles });
      continue;
    }

    if (cur.state !== 'OPEN') continue;

    const prevLabels = new Set(prev?.labels ?? []);
    if (cur.labels.includes('partial-repro') && !prevLabels.has('partial-repro')) {
      partialRepros.push({ number: num, title: cur.title, entryTitles: titles });
    }

    if (
      prev &&
      cur.latestCommentAt &&
      cur.latestCommentAt !== prev.latestCommentAt &&
      (!prev.latestCommentAt || cur.latestCommentAt > prev.latestCommentAt) &&
      cur.latestCommentAuthor &&
      cur.latestCommentAuthor !== selfAuthor
    ) {
      newComments.push({
        number: num,
        title: cur.title,
        author: cur.latestCommentAuthor,
        excerpt: cur.latestCommentExcerpt ?? '',
        entryTitles: titles,
      });
    }
  }

  if (closedIssues.length > 0) {
    signals.push({
      kind: 'closed-issues',
      summary: `${closedIssues.length} tracked get-bb/bb issue(s) closed`,
      items: closedIssues,
    });
  }

  if (partialRepros.length > 0) {
    signals.push({
      kind: 'partial-repro',
      summary: `${partialRepros.length} tracked issue(s) gained partial-repro`,
      items: partialRepros,
    });
  }

  if (newComments.length > 0) {
    signals.push({
      kind: 'issue-comments',
      summary: `${newComments.length} tracked open issue(s) received new comments`,
      items: newComments,
    });
  }

  if (
    prevState?.bbVersion &&
    snapshot.bbVersion &&
    snapshot.bbVersion !== prevState.bbVersion
  ) {
    signals.push({
      kind: 'bb-upgraded',
      summary: `Installed BB changed from ${prevState.bbVersion} to ${snapshot.bbVersion}`,
      from: prevState.bbVersion,
      to: snapshot.bbVersion,
    });
  }

  const newUnfiled = snapshot.unfiledHighImpact.filter((t) => !prevUnfiled.has(t));
  if (newUnfiled.length > 0) {
    signals.push({
      kind: 'new-unfiled-high-impact',
      summary: `${newUnfiled.length} new unfiled daily/weekly friction(s)`,
      items: newUnfiled,
    });
  }

  const staleCooldownMs = staleCooldownDays * 86_400_000;
  const lastStaleAt = prevState?.lastStaleNotifiedAt ?? 0;
  const staleDue =
    snapshot.staleEntries.length > 0 && nowMs - lastStaleAt >= staleCooldownMs;
  if (staleDue) {
    signals.push({
      kind: 'stale-entries',
      summary: `${snapshot.staleEntries.length} friction entry(s) older than ${snapshot.staleDays} days`,
      items: snapshot.staleEntries.slice(0, 15),
      total: snapshot.staleEntries.length,
    });
  }

  const nextState = {
    ...prevState,
    bbVersion: snapshot.bbVersion ?? prevState?.bbVersion ?? null,
    issues: snapshot.issues,
    unfiledHighImpactTitles: [...snapshot.unfiledHighImpact].sort((a, b) => a.localeCompare(b)),
    lastCheckedAt: nowMs,
    lastStaleNotifiedAt: staleDue ? nowMs : (prevState?.lastStaleNotifiedAt ?? null),
  };

  return { signals, nextState };
}

export function buildTriagePrompt(signals, workspace) {
  const lines = [
    'Run a focused BB friction triage using the `personal/bb-friction-triage` skill (`skl preview personal/bb-friction-triage`).',
    `Workspace: ${workspace}`,
    'Only investigate the changes flagged below. Do not create or edit GitHub issues without Connor\'s explicit sign-off.',
    'Before running commands, prepend `$HOME/.bb/bin`, `$HOME/.local/share/mise/shims`, and `/opt/homebrew/bin` to `PATH`.',
    '',
    'Detected signals:',
  ];

  for (const sig of signals) {
    lines.push(`- **${sig.summary}**`);
    if (sig.kind === 'closed-issues') {
      for (const item of sig.items) {
        lines.push(
          `  - get-bb/bb#${item.number} (${item.title}) — linked friction(s): ${item.entryTitles.join('; ')}`,
        );
      }
    } else if (sig.kind === 'partial-repro') {
      for (const item of sig.items) {
        lines.push(
          `  - get-bb/bb#${item.number} (${item.title}) — check outer boundary and update issue if overstated`,
        );
      }
    } else if (sig.kind === 'issue-comments') {
      for (const item of sig.items) {
        lines.push(
          `  - get-bb/bb#${item.number} (${item.author}): ${item.excerpt}`,
        );
      }
    } else if (sig.kind === 'new-unfiled-high-impact') {
      for (const title of sig.items) {
        lines.push(`  - ${title}`);
      }
    } else if (sig.kind === 'stale-entries') {
      for (const title of sig.items) {
        lines.push(`  - ${title}`);
      }
      if (sig.total > sig.items.length) {
        lines.push(`  - ...and ${sig.total - sig.items.length} more`);
      }
    }
  }

  return lines.join('\n');
}

function runCmd(cmd, args, { stdinText = '', timeout = 60_000 } = {}) {
  return spawnSync(cmd, args, {
    input: stdinText,
    encoding: 'utf8',
    timeout,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function runJson(cmd, args, { stdinText = '', allowErrorCodes = [] } = {}) {
  const proc = runCmd(cmd, args, { stdinText });
  let payload = null;
  try {
    payload = JSON.parse(proc.stdout || '');
  } catch {
    payload = null;
  }
  if (proc.status === 0 && payload !== null && typeof payload === 'object') {
    return payload;
  }
  const code = payload?.error?.code;
  if (code && allowErrorCodes.includes(code)) {
    return null;
  }
  const detail = (proc.stderr || proc.stdout || `exit ${proc.status}`).trim();
  throw new Error(`${cmd} ${args.join(' ')} failed: ${detail}`);
}

function threadIsOpen(bb, threadId) {
  if (!threadId) return false;
  const data = runJson(bb, ['thread', 'show', threadId, '--json'], {
    allowErrorCodes: ['thread_not_found'],
  });
  if (!data) return false;
  const thread = data.thread ?? data;
  return thread.archivedAt == null && thread.deletedAt == null;
}

function readBbVersion(bb) {
  const proc = runCmd(bb, ['--version'], { timeout: 15_000 });
  if (proc.status !== 0) return null;
  return (proc.stdout || '').trim().split(/\r?\n/)[0] || null;
}

function fetchGithubIssues(numbers) {
  const issues = {};
  for (let offset = 0; offset < numbers.length; offset += GRAPHQL_BATCH_SIZE) {
    const batch = numbers.slice(offset, offset + GRAPHQL_BATCH_SIZE);
    const fields = batch
      .map(
        (n) =>
          `i${n}: issue(number: ${n}) { number title state labels(first: 10) { nodes { name } } comments(last: 1) { totalCount nodes { author { login } createdAt body } } }`,
      )
      .join(' ');
    const query = `query { repository(owner: "get-bb", name: "bb") { ${fields} } }`;
    const resp = runJson('gh', ['api', 'graphql', '-f', `query=${query}`]);
    const repo = resp?.data?.repository ?? {};
    for (const n of batch) {
      const node = repo[`i${n}`];
      if (!node) continue;
      const lastComment = node.comments?.nodes?.[0] ?? null;
      const firstLine = lastComment?.body
        ? lastComment.body.trim().split(/\r?\n/)[0].slice(0, 140)
        : null;
      issues[String(n)] = {
        state: node.state,
        title: node.title,
        labels: (node.labels?.nodes ?? []).map((l) => l.name).sort((a, b) => a.localeCompare(b)),
        commentCount: node.comments?.totalCount ?? 0,
        latestCommentAt: lastComment?.createdAt ?? null,
        latestCommentAuthor: lastComment?.author?.login ?? null,
        latestCommentExcerpt: firstLine,
      };
    }
  }
  return issues;
}

function collectLiveSnapshot({ frictionsPath, bb, staleDays }) {
  const allData = runJson(process.execPath, [
    CHECK_SCRIPT,
    'list',
    '--json',
    '--limit',
    '0',
    frictionsPath,
  ]);
  const staleData = runJson(process.execPath, [
    CHECK_SCRIPT,
    'list',
    '--stale-days',
    String(staleDays),
    '--json',
    '--limit',
    '0',
    frictionsPath,
  ]);

  const entries = allData.entries ?? [];
  const { numbers, byNumber } = extractTrackedIssues(entries);
  const issues = numbers.length > 0 ? fetchGithubIssues(numbers) : {};
  const issueTitlesByNumber = Object.fromEntries(
    [...byNumber.entries()].map(([num, titles]) => [String(num), titles]),
  );

  const unfiledHighImpact = entries
    .filter(
      (e) =>
        e.upstream === 'none' &&
        (e.impact === 'daily' || e.impact === 'weekly'),
    )
    .map((e) => e.title);

  return {
    bbVersion: readBbVersion(bb),
    issues,
    issueTitlesByNumber,
    unfiledHighImpact,
    staleEntries: (staleData.entries ?? []).map((e) => e.title),
    staleDays,
  };
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) return null;
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}

function saveState(statePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(statePath)), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, statePath);
}

function parseCliArgs(argv) {
  const opts = {
    project: process.env.BB_PROJECT_ID || '',
    workspace: os.homedir(),
    host: '',
    frictions: DEFAULT_FRICTIONS,
    state: DEFAULT_STATE,
    bb: process.env.BB_CLI || 'bb',
    staleDays: 30,
    staleCooldownDays: 14,
    seed: false,
    dryRun: false,
    noNotify: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--project':
        opts.project = next();
        break;
      case '--workspace':
        opts.workspace = next();
        break;
      case '--host':
        opts.host = next();
        break;
      case '--frictions':
        opts.frictions = path.resolve(next());
        break;
      case '--state':
        opts.state = path.resolve(next());
        break;
      case '--bb':
        opts.bb = next();
        break;
      case '--stale-days':
        opts.staleDays = Number(next());
        break;
      case '--stale-cooldown-days':
        opts.staleCooldownDays = Number(next());
        break;
      case '--seed':
        opts.seed = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--no-notify':
        opts.noNotify = true;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node watch-frictions.mjs [options]

Options:
  --project <id>             BB project ID (default: $BB_PROJECT_ID)
  --workspace <path>         Workspace directory for spawned thread (default: $HOME)
  --host <id>                BB host ID for spawned thread
  --frictions <path>         Path to sdk-frictions.md
  --state <path>             State file path (default: ~/.local/state/bb-frictions-watch.json)
  --bb <path>                BB CLI binary (default: $BB_CLI or bb)
  --stale-days <N>           Flag entries older than N days (default: 30)
  --stale-cooldown-days <N>  Minimum days between stale-entry alerts (default: 14)
  --seed                     Seed baseline state without spawning a thread
  --dry-run                  Print JSON signals without writing state or spawning
  --no-notify                Skip push notification when spawning a thread
  -h, --help                 Show this help`);
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const prevState = loadState(opts.state);

  if (opts.seed) {
    const snapshot = collectLiveSnapshot({
      frictionsPath: opts.frictions,
      bb: opts.bb,
      staleDays: opts.staleDays,
    });
    const nowMs = Date.now();
    saveState(opts.state, {
      threadId: prevState?.threadId ?? null,
      bbVersion: snapshot.bbVersion,
      issues: snapshot.issues,
      unfiledHighImpactTitles: [...snapshot.unfiledHighImpact].sort((a, b) => a.localeCompare(b)),
      initializedAt: prevState?.initializedAt ?? nowMs,
      lastCheckedAt: nowMs,
      lastStaleNotifiedAt: prevState?.lastStaleNotifiedAt ?? null,
    });
    console.log(
      `Seeded ${opts.state}: BB ${snapshot.bbVersion ?? 'unknown'}, ${Object.keys(snapshot.issues).length} tracked issues, ${snapshot.unfiledHighImpact.length} unfiled daily/weekly entries.`,
    );
    return;
  }

  if (!opts.dryRun && threadIsOpen(opts.bb, prevState?.threadId)) {
    return;
  }

  const snapshot = collectLiveSnapshot({
    frictionsPath: opts.frictions,
    bb: opts.bb,
    staleDays: opts.staleDays,
  });

  if (prevState === null && !opts.dryRun) {
    const nowMs = Date.now();
    saveState(opts.state, {
      threadId: null,
      bbVersion: snapshot.bbVersion,
      issues: snapshot.issues,
      unfiledHighImpactTitles: [...snapshot.unfiledHighImpact].sort((a, b) => a.localeCompare(b)),
      initializedAt: nowMs,
      lastCheckedAt: nowMs,
      lastStaleNotifiedAt: null,
    });
    return;
  }

  const { signals, nextState } = computeFrictionSignals(prevState, snapshot, {
    staleCooldownDays: opts.staleCooldownDays,
  });

  if (opts.dryRun) {
    console.log(
      JSON.stringify(
        {
          hasBaseline: prevState !== null,
          openThreadId: prevState?.threadId ?? null,
          bbVersion: snapshot.bbVersion,
          trackedIssuesCount: Object.keys(snapshot.issues).length,
          unfiledHighImpactCount: snapshot.unfiledHighImpact.length,
          staleEntriesCount: snapshot.staleEntries.length,
          signals,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (signals.length === 0) {
    saveState(opts.state, nextState);
    return;
  }

  if (!opts.project) {
    throw new Error('missing --project (or BB_PROJECT_ID)');
  }

  const spawnArgs = [
    'thread',
    'spawn',
    '--project',
    opts.project,
    '--environment',
    opts.workspace,
    '--title',
    TITLE,
    '--prompt-file',
    '-',
    '--json',
  ];
  if (opts.host) {
    spawnArgs.push('--host', opts.host);
  }

  const prompt = buildTriagePrompt(signals, opts.workspace);
  const created = runJson(opts.bb, spawnArgs, { stdinText: prompt });
  const threadId = created.id;
  if (!threadId) {
    throw new Error(`bb thread spawn returned no thread id: ${JSON.stringify(created)}`);
  }

  saveState(opts.state, {
    ...nextState,
    threadId,
    spawnedAt: Date.now(),
  });

  if (!opts.noNotify) {
    const summaryLine = signals.map((s) => s.summary).join('; ');
    const notify = runCmd(opts.bb, [
      'push-notifications',
      'send',
      '--title',
      'BB friction triage ready',
      '--body',
      summaryLine.slice(0, 200),
      '--thread',
      threadId,
      '--json',
    ]);
    if (notify.status !== 0) {
      console.error(
        `warning: push notification failed: ${(notify.stderr || notify.stdout).trim()}`,
      );
    }
  }

  console.log(`Spawned ${threadId}: ${signals.map((s) => s.summary).join('; ')}`);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
