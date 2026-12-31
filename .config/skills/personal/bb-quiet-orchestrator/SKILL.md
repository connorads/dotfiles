---
name: bb-quiet-orchestrator
description: >-
  Delegates a multi-worker build, review, and fix job behind a single BB
  orchestrator thread so the main conversation stays clean, interactive, and
  wakes once on the final report. Use when the user asks to run a build or
  feature quietly in the background, keep the main thread noise-free while
  sub-agents fan out (builders, reviewers, fixers), or use the
  Main -> Orchestrator -> Workers pattern in BB. Not for a single task the
  current thread can do directly, not for fixed deterministic review panels
  (use BB Workflows), and not for turning the current thread into a
  long-running multi-workstream supervisor (use bb-coordinator).
---

# BB quiet orchestrator

> **Does Main stay free while the build runs, and does it wake only once
> (or when a human call is genuinely needed)?**

Keep the main conversation clean by putting one **Orchestrator** thread between
Main and the worker fleet. Main returns immediately so the user can keep
talking; the Orchestrator writes the contract, fans out hidden fast-model
workers, runs checks and reviews, and wakes Main once at the end.

```text
You <-> Main (clean, interactive)
          |-- spawn (--parent-notifications stuck) --> Orchestrator (one turn)
          |                                              |-- hidden workers (builders)
          |                                              |-- local checks + hidden workers (reviewers/fixes)
          |<-- 1 queued final report (--mode queue) -----|
```

## Boundaries

- **Single task Main can do directly:** do it in Main without an orchestrator.
- **Deterministic fan-out or review panels** needing resume caching and a chat
  progress card: use BB Workflows (`bb_workflow_run`). An Orchestrator may also
  call `bb_workflow_run` for large fixed waves inside a longer build.
- **Current thread supervising an ongoing multi-workstream backlog** with state
  files and coordinator handovers: use `bb-coordinator`.

## Layer 1: Main spawns one Orchestrator and stops

1. Verify nesting headroom if Main is already a child thread:
   `bb thread show --self --json` must report `"canSpawnChild": true` (BB caps
   parent nesting at depth 3; grandchildren of a child thread cannot spawn
   further children).
2. Confirm the Orchestrator and worker `(provider, model, reasoning)` tuples
   against `bb provider models <provider> --environment "$BB_ENVIRONMENT_ID" --json`
   if overriding defaults. Never guess model IDs.
3. Choose the workspace:
   - Reuse `"$BB_ENVIRONMENT_ID"` when working directly in the current checkout
     or worktree.
   - Pass `--new-environment worktree` when isolating edits from uncommitted
     work in Main.
4. Write the Orchestrator brief to `"$BB_THREAD_STORAGE/orchestrator-prompt.md"`
   (never the repo root) and pass the absolute path to `scripts/wait-workers.py`
   inside that brief so the Orchestrator runs it directly.
5. Spawn the Orchestrator and end your turn immediately:

```sh
bb thread spawn \
  --project "$BB_PROJECT_ID" \
  --environment "$BB_ENVIRONMENT_ID" \
  --parent-self \
  --parent-notifications stuck \
  --lifecycle-owner-thread "$BB_THREAD_ID" \
  --title "Orchestrator: <short task>" \
  --json \
  --prompt-file "$BB_THREAD_STORAGE/orchestrator-prompt.md"
```

- `--parent-notifications stuck` silences intermediate turns while still waking
  Main on failures, interruptions, or blockers.
- `--lifecycle-owner-thread "$BB_THREAD_ID"` stops and archives the
  Orchestrator and its workers if Main is archived.
- Omit `--permission-mode` so BB inherits `auto` (and adapts to `full` on ACP).
- Reply with bare `@thread:<orch-id>` (never wrap `@thread:...` mentions in backticks) and stop. Do not wait on the Orchestrator.

While the Orchestrator runs, Main has full read access to every sub-session on
demand:

```sh
bb thread show <orch-id>
bb thread list --parent-thread <orch-id> --include-hidden
bb thread log <thread-id> --format minimal --limit 20
bb thread output <thread-id>
```

## Layer 2: Orchestrator brief contract

Include these exact rules in the Orchestrator's prompt, substituting Main's
actual `$BB_THREAD_ID` and the resolved path to `scripts/wait-workers.py`:

1. **Contract first.** Write the shared interface contract and file ownership
   map into `"$BB_THREAD_STORAGE/contract.md"` (or a workspace path only if the
   task asks for a repo doc) before spawning builders. Pass its expanded
   absolute path (or inline the contract) in worker briefs, because each worker
   has a separate `$BB_THREAD_STORAGE`. Assign non-overlapping files to
   parallel builders.
2. **Scratch hygiene.** Put all worker prompt files and spawn JSON under
   `"$BB_THREAD_STORAGE"`, never in the repository checkout.
3. **Spawn hidden fast-model workers:**

```sh
bb thread spawn \
  --project "$BB_PROJECT_ID" \
  --environment "$BB_ENVIRONMENT_ID" \
  --parent-self \
  --visibility hidden \
  --parent-notifications stuck \
  --lifecycle-owner-thread "<MAIN_THREAD_ID>" \
  --provider "<worker-provider>" --model "<worker-model>" --reasoning-level "<level>" \
  --title "<Role: target>" \
  --json \
  --prompt-file "$BB_THREAD_STORAGE/worker-<n>.md"
```

   Workers inherit the Orchestrator's workspace when `--environment "$BB_ENVIRONMENT_ID"`
   is passed. Omit `--permission-mode`. Use `--visibility hidden` so workers
   stay out of the sidebar and unread counts.

4. **Wait with `scripts/wait-workers.py` (EXECUTE), not raw `bb thread wait`.**
   Raw `bb thread wait` hangs until timeout when a hidden worker blocks on an
   approval or question, and shell `wait` swallows non-zero exit codes. Run:

```sh
"<path-to-skill>/scripts/wait-workers.py" --timeout 300 <w1> <w2> ...
```

   Handle its exit codes:

- `0` - all workers reached `idle`. Read `output_preview` (full output is
  saved at `output_file` under `$BB_THREAD_STORAGE/workers/`).
- `1` - a worker is `blocked` (pending interaction), `error`, or `archived`.
  For `blocked`, inspect `bb thread interactions show <interaction-id> <worker-id>`:
  answer technical questions within your brief via
  `bb thread interactions answer`; never self-approve tool approvals or
  irreversible/taste calls - escalate those to Main with `--mode queue` and
  the worker's `@thread:<id>`.
- `2` - timeout reached while workers are still active. Re-run
  `scripts/wait-workers.py` with the printed `remaining_active` IDs to keep
  waiting in the same turn without hitting provider shell timeouts.

5. **Verify and review inside the Orchestrator.** After builders finish, run
   the repo's checks (tests, typecheck, build) directly in the Orchestrator,
   fan out parallel hidden reviewers with `scripts/wait-workers.py`, dispatch a
   targeted fix worker if checks or reviews find real bugs, and re-verify.
6. **Send one queued report to Main.** Never send intermediate progress pings.
   When verified complete (or genuinely blocked on a human decision), send one
   message:

```sh
bb thread tell "<MAIN_THREAD_ID>" --mode queue --message-file - <<'REPORT'
<outcome, files changed, checks run (passed/failed/skipped), worker @thread IDs, open questions if any>
REPORT
```

   Always pass `--mode queue`. Default `--mode steer` and `--mode auto`
   interrupt an active Main turn and cancel in-flight tool calls; `--mode queue`
   waits behind an active turn and dispatches immediately when Main is idle.

## Support files

- `scripts/wait-workers.py` (EXECUTE) - polls worker threads, fails fast on
  pending interactions or errors, saves full outputs to `$BB_THREAD_STORAGE/workers/`,
  and returns bounded JSON.
- `tests/` holds unit tests for `scripts/wait-workers.py` (`python3 -B -m unittest discover -s tests`).
- `evals/evals.json` holds dry-run and live evaluation prompts.
