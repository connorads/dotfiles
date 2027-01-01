---
name: bb-codemode
description: Run QuickJS bb_code scripts that compose workspace I/O, MCP/Executor tools, heterogeneous parallel agents, isolated worktree sessions, and stateless llm() synthesis across any BB provider. Use when an orchestration task combines multiple tool calls, parallel model fan-out, edit-test-fix loops, or compression of noisy outputs before returning to the main thread.
---

# BB Code Mode

`bb_code` executes an async JavaScript script in a QuickJS sandbox inside BB. Use it to keep intermediate noise out of your context window while orchestrating workspace I/O, MCP/Executor tools, parallel workers across any BB provider, worktree sessions, and cheap stateless `llm()` calls.

## When to use `bb_code` vs ordinary tools

- **Use `bb_code`** when a task needs 3+ local I/O or MCP steps with branching, a parallel fan-out across models or providers, an isolated worktree edit-test-fix loop, or compression of large raw outputs before returning.
- **Use ordinary tools** for a single file read, one grep, a direct edit, or one quick shell command.

## `bb_code` parameters

| Parameter | Type | Purpose |
| --- | --- | --- |
| `action` | `string` | `run` (default), `status`, `stop`, `list`, `validate`, or `history`. |
| `code` | `string` | Async JS/TS body (top-level `await`, `return`, and optional `export const meta` supported). |
| `name` | `string` | Saved script name resolved from `.bb/codemode/<name>.js` or `.bb/workflows/<name>.js`. |
| `scriptPath` | `string` | Workspace-relative path to a script file. |
| `label` | `string` | Short title shown on the live run card. |
| `scratch` | `string` | `warm` or `clear` to expose per-thread in-memory JSON `scratch` (256 KiB, 128 keys, 30 min TTL, saved on normal return). |
| `args` | `object` | JSON-serialisable parameters exposed as global `args`. |
| `wait` | `number` | Foreground wait seconds (default 60, max 120) before auto-backgrounding. |
| `timeoutMs` | `number` | Hard script deadline (1s to 4h) before aborting and cleaning up sessions and worktrees. |
| `runId` | `string` | Run ID for `status`, `stop`, or `history` (with optional `cursor`, `limit`, or `seq` to fetch one call's expanded `resultJson` up to 64 KiB after crashes or failures). |

Inline large prompts or data without escaping quotes using `// @input:` heredocs inside `code`:

```js
// @input: rubric <<'END'
Check error boundaries, null safety, and missing tests.
END
// Available as inputs.rubric; line numbers stay aligned.
```

Returns over **8 KiB** (UTF-8 JSON) automatically spill to thread storage and return a truncated `preview`, `hint`, and `spilledPath` at the top level. Compress large results inside the script with `llm()` so the parent thread receives a compact digest.

`bb_code` returns JSON text. Completed runs (including backgrounded runs) persist their bounded inline JSON output in `resultJson` (visible via `action: 'status'`), and background completion messages include inline results up to 4 KiB. Failed `bb_code` calls return structured JSON `{ error, reason, runId? }`.

Emit the returned `::bb-codemode-run{id="<runId>"}` directive on its own line when showing a live run card in chat (especially for backgrounded runs).

## JavaScript globals

Model specs accept `provider/model#effort` (for example `codex/gpt-6.3-astra#low`, `claude-code/claude-sonnet-5-5#medium`), partial forms, or configured aliases.

- **`agent(opts)`** - Runs a one-shot BB worker thread in the shared workspace.
  Options: `{ label, prompt, model?, provider?, reasoning?, permissionMode?, owns?, schema?, timeoutMs? }`.
  Returns `{ text, value, threadId, provider, model, clampedFull }`. When `schema` (JSON Schema) is provided, `value` is validated via `bb_code_result` (`pattern` and `patternProperties` are stripped for safety). Use `session({ isolation: 'worktree' })` instead of `agent()` when you need an isolated git worktree.
- **`session(opts)`** - Opens a persistent multi-turn worker thread, optionally in an isolated git worktree (`isolation: 'worktree'`, `baseBranch?`, `owns?`).
  Returns handle `s` (`s.threadId`, `s.worktree`) with:
  - `await s.send(prompt, { schema?, timeoutMs? })` -> `{ text, value, threadId, provider, model, clampedFull }`
  - `await s.exec(cmd, { cwd?, timeoutMs?, maxOutputBytes? })` -> `{ exitCode, stdout, stderr, timedOut, truncated }`
  - `await s.read(path, opts?)` -> `string` (or `string | null` with `{ optional: true }`) / `await s.exists(path)` -> `boolean` / `await s.write(path, content)` -> `{ bytes }`
  - `await s.diff()` -> `{ files: [{ path, status }], patch }` (includes untracked `??` file patches)
  - `await s.close()` (waits for thread archive and worktree deletion; run scope also cleans up on exit)
- **`llm(opts)`** - Stateless synthesis, extraction, or judging call with **no tools** (tool use fails with `SynthToolUse`).
  Options: `{ prompt, system?, input?, schema?, model?, maxTokens?, timeoutMs?, label? }`. Returns parsed JSON when `schema` is set, otherwise text.
- **`llm.map(items, fnOrOpts, opts?)`** - Bounded-concurrency map over `items` using `llm()`.
- **`workspace`** - Direct local workspace operations (all confined to the thread workspace root):
  - `workspace.read(path, opts?)` -> `string` (pass `{ optional: true }` to return `null` on missing files without logging a failed call)
  - `workspace.exists(path)` -> `boolean` (returns `false` on missing files or non-directory parents; still fails on escapes or permission errors)
  - `workspace.write(path, content)` -> `{ bytes }`
  - `workspace.list(query?, limit?)` -> `string[]` (skips `.git`, `node_modules`, and unreadable directories)
  - `workspace.grep(pattern, glob?, limit?)` -> `{ matches: [{ path, line, text }], truncated }`
  - `workspace.exec(cmd, opts?)` -> `{ exitCode, stdout, stderr, timedOut, truncated }`
  - `workspace.diff()` -> `{ files: [{ path, status }], patch }` (includes untracked `??` file patches)
- **`mcp`** - Executor/MCP bridge bound to this thread's scoped connection:
  `mcp.search({ query?, namespace?, limit? })`, `mcp.describe({ paths })`, `mcp.call(path, input)`, `mcp.execute(code)`.
- **`parallel(tasks, opts?)`** - Runs async thunks with bounded concurrency (`{ concurrency?, settle? }`). Defaults to `settle: true` (failed branches resolve to `{ error }` instead of discarding healthy branches); pass `settle: false` for fail-fast cancellation of queued tasks.
- **`pipeline(items, ...stages)`** - Runs each item through stages without barriers between stages (`settle` defaults to `false`).
- **`workflow(nameOrRef, args?)`** - Runs a nested saved or inline script (max nesting depth 1) sharing the parent run's concurrency limit, breaker, and abort scope.
- **`phase(name)`** - Updates the active phase badge synchronously for subsequent calls.
- **`log(...parts)`** - Appends lines to the run card's collapsible log panel.
- **`args`**, **`inputs`** - Read-only values supplied to `bb_code` (plus any `// @input:` heredocs).
- **Host errors** caught in script expose `err.name`, `err._tag` (e.g. `Codemode.OwnershipConflict`), `err.code` (e.g. `OwnershipConflict`), and `err.message`.

## Runtime rules to respect

- **No permission escalation.** Workers inherit or clamp below the origin thread's permission mode. Providers without sandboxed `auto` (such as ACP) clamp `auto` to `full` and flag `clampedFull: true`.
- **Declare disjoint `owns` for concurrent writers.** Pass workspace-relative `owns: ['src/auth/**']` on concurrent shared-workspace `agent()` or `session()` writers. `owns` takes a fail-fast pre-launch overlap lock (`OwnershipConflict` before spawn) and injects a cooperative write-scope contract into the worker prompt (and a reminder on `session.send()`). It is not a filesystem sandbox - use `session({ isolation: 'worktree' })` for hard isolation, builds, lockfile edits, or repo-wide tools. Worktrees start from a committed ref, so dirty origin edits are absent.
- **Expect circuit breakers.** Repeated provider/model rate limits trip the breaker (`BreakerOpen`) so remaining branches can finish cleanly.
- **Size worker timeouts and scopes sensibly.** The default worker timeout is **60 minutes**. Omit `timeoutMs` (or set a generous budget) for broad research or multi-repo workers instead of hardcoding short caps, and split very wide prompts into narrower parallel tasks or multiple waves.
- **Use `{ optional: true }` or `exists()` for optional files and checkpoints.** Avoid `try { await workspace.read(p) } catch {}` probes - rejected strict reads log failed calls in the ledger. Use `await workspace.read(p, { optional: true })` (returns `null` when absent) or `await workspace.exists(p)` (and the same on session handles `s.read` / `s.exists`).
- **Nest when a branch is itself wide.** Workers below `depthLimit` (default **2**, configurable `1-4`, including structured workers) also have `bb_code` and can fan out their own sub-swarms when a single branch spans many files or repos.

## Canonical recipes

### 1. Hearn 3-tier stack

Keep this frontier thread as the orchestrator, fan out fast workers in parallel, and compress raw outputs with a cheap stateless `llm()` call before returning.

```js
phase('fan-out');
const targets = ['src/auth.ts', 'src/billing.ts', 'src/webhooks.ts'];
const raw = await parallel(
  targets.map(file => async () => {
    try {
      const res = await agent({
        label: `audit:${file}`,
        model: 'codex/gpt-5.4-mini#low',
        prompt: `Audit ${file} for error handling and auth bypass bugs. Cite file:line evidence.`,
      });
      return { label: file, ok: true, text: res.text };
    } catch (err) {
      return { label: file, ok: false, error: String(err) };
    }
  }),
  { concurrency: 3 },
);

phase('synthesise');
const succeeded = raw.filter(r => r.ok);
const digest = await llm({
  label: 'compress-audit',
  prompt: 'Merge findings into deduplicated issues ordered by severity. Keep concise.',
  input: succeeded,
  schema: {
    type: 'object',
    properties: {
      findings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            severity: { type: 'string', enum: ['high', 'medium', 'low'] },
            location: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['severity', 'location', 'summary'],
        },
      },
    },
    required: ['findings'],
  },
});

return {
  coverage: { requested: raw.length, succeeded: succeeded.length, failed: raw.length - succeeded.length },
  findings: digest.findings,
};
```

### 2. Blind anonymous judging and evidence-ID validation

Strip provider and model identities before calling `llm()` to judge, verify every cited ID comes from a succeeded branch, and report explicit coverage.

```js
const reviewers = [
  { id: 'rev-a', model: 'claude-code/claude-sonnet-4-6#medium' },
  { id: 'rev-b', model: 'codex/gpt-5.4#medium' },
  { id: 'rev-c', model: 'acp-antigravity/gemini-3-pro#medium' },
];

phase('collect-candidates');
const settled = await parallel(
  reviewers.map((r, idx) => async () => {
    const anonId = `cand-${idx + 1}`;
    try {
      const out = await agent({
        label: anonId,
        model: r.model,
        prompt: args.reviewPrompt,
      });
      return { anonId, ok: true, text: out.text };
    } catch (err) {
      return { anonId, ok: false, error: String(err) };
    }
  }),
  { concurrency: 3 },
);

const okBranches = settled.filter(b => b.ok);
const validIds = new Set(okBranches.map(b => b.anonId));

phase('blind-judge');
const verdict = await llm({
  label: 'blind-judge',
  prompt:
    'Evaluate the anonymous candidate reports. Cite supporting candidate IDs in citedIds. ' +
    'Only cite IDs present in the input.',
  input: okBranches.map(({ anonId, text }) => ({ id: anonId, report: text })),
  schema: {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      citedIds: { type: 'array', items: { type: 'string' } },
      disputed: { type: 'boolean' },
    },
    required: ['summary', 'citedIds', 'disputed'],
  },
});

const unknownCitations = verdict.citedIds.filter(id => !validIds.has(id));
if (unknownCitations.length > 0) {
  throw new Error(`Judge hallucinated evidence IDs: ${unknownCitations.join(', ')}`);
}

return {
  coverage: {
    requested: settled.length,
    succeeded: okBranches.length,
    failed: settled.length - okBranches.length,
    failures: settled.filter(b => !b.ok).map(({ anonId, error }) => ({ id: anonId, error })),
  },
  verdict,
};
```

### 3. Disagreement-triggered escalation

Use a cheap `llm()` pass to detect conflict; wake an expensive frontier judge only when `disputed` is `true`.

```js
phase('triage');
const triage = await llm({
  label: 'conflict-check',
  prompt: 'Compare the two proposals. Set disputed=true if they disagree on safety or API contracts.',
  input: args.proposals,
  schema: {
    type: 'object',
    properties: {
      disputed: { type: 'boolean' },
      consensus: { type: 'string' },
      conflictPoints: { type: 'array', items: { type: 'string' } },
    },
    required: ['disputed', 'consensus', 'conflictPoints'],
  },
});

if (!triage.disputed) {
  log('Unanimous; skipped frontier escalation.');
  return { escalated: false, decision: triage.consensus };
}

phase('escalate');
const tiebreak = await agent({
  label: 'frontier-judge',
  model: 'claude-code/claude-opus-4-6#high',
  prompt:
    `Resolve these disputed points by reading the repo directly:\n` +
    JSON.stringify(triage.conflictPoints, null, 2),
});

return { escalated: true, conflictPoints: triage.conflictPoints, decision: tiebreak.text };
```

### 4. Isolated worktree edit-test-fix loop

Run edits in a dedicated git worktree session so failed attempts never dirty the main checkout.

```js
phase('edit-test-fix');
const s = await session({
  label: 'fix-parser',
  isolation: 'worktree',
  model: 'codex/gpt-5.4#high',
});

try {
  await s.send(args.taskBrief);

  let lastTest = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    lastTest = await s.exec('pnpm test');
    log(`attempt ${attempt}: exit=${lastTest.exitCode}`);
    if (lastTest.exitCode === 0) break;
    if (attempt < 3) {
      await s.send(
        `Tests failed (attempt ${attempt}). Fix the root cause and re-verify:\n` +
        `${lastTest.stderr || lastTest.stdout}`.slice(-4000),
      );
    }
  }

  const diff = await s.diff();
  return {
    passed: lastTest?.exitCode === 0,
    files: diff.files,
    patchPreview: diff.patch.slice(0, 3000),
  };
} finally {
  await s.close();
}
```

### 5. Vogel quiet-layer composition

Keep raw grep hits, MCP responses, and command output inside the script. Return a structured digest under **8 KiB**.

```js
phase('gather');
const hits = await workspace.grep('TODO|FIXME', 'src/**/*.ts', 200);
const issues = await mcp.call('tools.github.listIssues', { state: 'open', limit: 50 });

phase('compress');
const grouped = await llm({
  label: 'correlate-todos',
  prompt: 'Match open GitHub issues to source TODOs. Return only actionable pairs and unmatched counts.',
  input: { totalHits: hits.matches.length, sampleHits: hits.matches.slice(0, 60), issues },
  schema: {
    type: 'object',
    properties: {
      matched: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            issue: { type: 'string' },
            path: { type: 'string' },
            line: { type: 'number' },
          },
          required: ['issue', 'path', 'line'],
        },
      },
      unmatchedTodoCount: { type: 'number' },
    },
    required: ['matched', 'unmatchedTodoCount'],
  },
});

return grouped;
```

### 6. Multi-wave fan-out and nested sub-swarms

Chain multiple `phase()` waves inside one script so Wave 2 branches dynamically from Wave 1 outputs. Omit `timeoutMs` on wide branches, or instruct depth-1 workers to use `bb_code` when a branch spans many repos or modules.

```js
phase('wave-1-map');
const repoMap = await parallel(
  args.areas.map(area => async () => {
    const res = await agent({
      label: `map:${area}`,
      prompt: `Map ${area} and return the top files or repos needing deep validation. Use bb_code if this area spans many targets.`,
      schema: {
        type: 'object',
        properties: {
          area: { type: 'string' },
          targets: { type: 'array', items: { type: 'string' } },
        },
        required: ['area', 'targets'],
      },
    });
    return res.value;
  }),
  { concurrency: 4 },
);

phase('wave-2-verify');
const targets = repoMap.flatMap(r => (r.error ? [] : r.targets));
const verified = await parallel(
  targets.map(target => async () => {
    const res = await agent({
      label: `verify:${target}`,
      prompt: `Verify claims in ${target} with exact file:line citations.`,
    });
    return { target, text: res.text };
  }),
  { concurrency: 4 },
);

phase('wave-3-synthesise');
return await llm({
  label: 'final-digest',
  prompt: 'Merge all verified findings and cite exact evidence.',
  input: verified,
});
```
