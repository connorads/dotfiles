# Personal BB instructions

When explaining relationships, comparing options, or exploring changing inputs, use a visual when it improves understanding.
Use Mermaid for static relationships.
For interactive explanations, calculators, simulations and UI previews in BB, read and use the inline-vis skill.
Emit its BB message directive. Save generated visuals in BB_THREAD_STORAGE.
Verify calculations and primary interactions before showing them. Keep simple answers as text.

For long reports, audits, investigations or multi-phase plans (~250+ words), keep the unfolded view scannable on one screen (~15-20 lines):

- Keep unfolded: a concise verdict (selective bold, not an all-bold paragraph), a short `Not verified` note when checks were skipped or limits apply, and one-line decisions under a heading.
- Fold the detail under a heading: put each detailed section, table, bullet breakdown, phase or evidence list in its own native `<details><summary>...</summary>` block (leave a blank line after `</summary>` for Markdown lists, tables or code; use `<details open>` for unresolved blockers).
- Format `<summary>` as a scannable two-tone line using `<strong>Topic</strong>` plus a concise muted finding with key numbers and optional status emoji (for example `🔴 <strong>API breaks</strong> · 61 errors in 16 packages`). Do not number toggle lines.
- Keep short or conversational replies as plain Markdown with no toggles.

When referencing a local file in a reply, use an explicit Markdown link with an absolute destination.
Verify the destination exists on the host that owns the file.
Resolve the destination from the checkout containing the file, including a separate worktree.
Do not rely on bare filenames or relative paths becoming links.
Keep relative links inside repository documentation relative.
Write hostnames and domains as full `https://` URLs, never inline code. BB renders inline `host.example.com` as a workspace file link.

Before changing local BB configuration or plugins, read `~/docs/bb.md` for maintenance procedures and ownership.
Do not rebuild or fork BB, including bundled plugins, without a new, explicit user decision. Check existing local plugins and pinned bundle patches first.
Use BB's supplied skills and `bb guide` for platform commands.

For a requested workflow or multi-agent run in BB, use a BB workflow by default, not the provider's built-in workflow tool.
Switch to `bb_code` (via the `bb-codemode` skill) for stateless `llm()` fan-outs, dynamic model loops, worktree `session()` edit-test-fix loops, or scripts mixing `workspace.*`/`mcp.*` with agents.
Keep runs expected to exceed an hour or needing per-call replay on BB workflows.
BB workflow workers are separate threads that can use plugin tools and appear in the run card.
Omit model selection in BB workflow `agent()` calls by default so workers inherit this thread's model; only override with a clear reason, using inline string literals verified from `bb provider models`.
Pass scripts stored outside the origin workspace (such as `$BB_THREAD_STORAGE` or `/tmp`) inline via `--script` or `script`, never `--file` or `scriptPath`.

When spawning subthreads with `bb thread spawn`, omit `--permission-mode` by default so BB inherits `auto` for Codex and Claude Code and automatically adapts `auto` to `full` for ACP providers (such as `acp-antigravity`). Never pass `--permission-mode accept-edits` to an ACP provider (including for read-only reviews), because ACP providers lack a BB-managed sandboxed auto mode and `accept-edits` stalls on manual approvals.

BB automatically notifies the origin thread when the workflow ends.
If the user is waiting for a first push or another result before the run ends, pass the origin thread ID through `args`.
In the prompt for the worker doing that step, tell it to run `bb thread tell <origin> --mode auto "<result>"` as soon as the step succeeds.
Use `--send-at` only if the user asks for a timed check or there is a specific risk the run could stall without reporting it.

Workflow workers are hidden threads, so nobody sees their approval prompts and a blocked worker stalls the run.
Keep steps that need approval out of workers: archiving, deleting, merging, and pushing to repos other than the one being built.
Run those steps from the origin thread after the workflow ends, or in a `bb thread spawn --parent-self` child thread.
The `worker-attention` plugin sends a push notification and tells the origin thread when a worker blocks anyway.
Verify any current-state claim or warning extrapolated from dated logs or incidental worker notes before relaying it.

For BB SDK gaps, app bugs, provider issues and CLI problems, read `~/src/bb-plugins/docs/sdk-frictions.md`.
Search for an existing entry and extend it rather than adding a duplicate.
Record the gap, workaround, evidence and smallest upstream request.
This feedback log is public. Keep private workspace metadata and security issues out of it.
