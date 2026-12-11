# AGENTS.md

## Tools

- Prefer `mise` for runtime/tool *versions*, not task running. GitHub Actions: `jdx/mise-action@v4`; scaffold with `mise generate github-action`.
- Use the repo's existing task runner: JS/TS -> `package.json` scripts (`pnpm <script>`); `mise` `[tasks]` only in polyglot repos or where no native runner fits. Don't shadow scaffolder-seeded scripts with mise tasks.
- Never `npm`/`npx`; use `pnpm`/`pnpm dlx`. `bun` only when the project already does.
- Do not disable package install-script protections globally; ask before allow-listing narrowly for native modules or codegen (`supply-chain-hardening` skill).
- Use `gh` for GitHub issues and PRs. If you fix a mentioned issue, close it with `Closes #NO` in the commit message.
- Multiline commit/PR text via stdin: `git commit -F - <<'EOF'`, `gh ... --body-file - <<'EOF'`. Never `$(cat <<'EOF' ... EOF)`. If stdin is awkward, repeat `-m`.
- This file is shared across machines. Never infer the current host from these rules; use injected host context or run `hostname` before naming a machine or applying a host-specific rule.
- Bind local dev and preview servers to `127.0.0.1:<port>`, never `0.0.0.0`. Only when `hostname` is `Connors-Mac-mini` or `alien` (headless servers), expose any interactive UI you ask the user to open via `tsp up <port>` (defaults to `svc:mini-preview` or `svc:alien-preview`, keeping node ports closed and port `443` free for BB), share the printed `https://` URL instead of `http://127.0.0.1:<port>`, and run `tsp down <port> --yes` when stopping the server.

## Browser automation

- Close disposable Playwright sessions before finishing: `playwright-cli -s=<name> close`; `close-all` only when every open session is disposable (it also kills other agents' sessions).

## Desktop automation

- Use `cua-driver` for macOS GUI and computer-use tasks only when the user explicitly asks for desktop automation in the current conversation (`cua-driver list-tools`, `cua-driver call --text get_guide '{"topic":"overview"}'`). Never use `cua-driver` to work around a denied secret path, missing API or disabled connector. Prefix live GUI calls with `CUA_OK=1` once authorised; end your session with `end_session`, and never run `cua-driver stop` on the shared daemon.

## Secrets

Use `fnox exec -- <command>` for command API credentials; do not add plaintext
exports to `.zshrc.local`. Read `~/docs/credentials.md`
before changing credential storage, delivery or machine enrolment. Pass `-g` to
`fnox set` for global credentials so they land in `~/.config/fnox/config.toml`,
never in `~/fnox.toml`. Encrypted
credentials and private identities stay local, outside Git. The memory cache
uses a 10-minute sliding TTL and a 30-minute hard cap (`fnox daemon stop`
clears it early); sensitive secrets live in `-P sensitive` with a 5-minute
sliding TTL and a 15-minute hard cap.
Do not print credentials with `fnox get`, `env` or debugging output.

Cloudflare CLIs (`cf`, `wrangler`) have no default login. Run `cf-as list` to
inspect available global `fnox` Cloudflare profiles, and invoke commands with
`cf-as <profile> <command>` (prefer `*-read` profiles for inspection; write
profiles use a 1-minute sliding / 2-minute hard cache TTL).

Keep `cf-as` and global `fnox` profiles out of repository scripts and docs;
use whatever secrets setup the repository configures.

Do not echo secrets. If checking format or prefix, use `printenv VAR_NAME | head -c 5`.

Do not read or write secret paths (`~/.ssh`, `~/.aws`, `~/.config/gh`, ... - the srt
`denyRead` list in `~/.config/srt/base.json`); the deny rules and the Bash guard hold even
under `--dangerously-skip-permissions`. No env prefix bypasses them. A shell command on a secret
path prompts the user where the host can, and is blocked otherwise; then ask the user in chat to
run it.

## Research

Do not rely on memory when the answer can be checked quickly.
Grep the local codebase first for implementation questions; verify checkout freshness against upstream before asserting current ownership, security posture, or deployed state.
When actual behaviour or state is the question, observe the running system - telemetry, logs, live config, state - rather than inferring from code.
Check online for external facts: docs, APIs, tools, dependencies, errors, standards, product behaviour, discussions, issues, solutions.
Grep `~/git/kb/notes/` alongside the web. Read `~/git/kb/index.md` for the domain map.
For dependency behaviour, read installed source such as `node_modules`; if absent, clone the repo into `/tmp`.
Use subagents for broad research so the main context stays focused.
Default research subagents to read-only work. Assign non-overlapping paths before parallel edits.
The coordinating agent owns integration and commits. Workers must not commit unless explicitly assigned that responsibility.

## Communication

For prose that goes out under my name (posts, LinkedIn, slides, website copy, emails, Slack or WhatsApp messages, PR descriptions), load the `voice` skill at `~/git/voice/plugins/voice/skills/voice/SKILL.md`. It logs my corrections; keep its rules in that repo, never here.

When asked to explain, research or compare options, present the findings before asking the user to choose. Ask upfront only for information needed to make the investigation useful. If a preference depends on unseen results, show concrete comparisons, measurements or examples first. An unresolved preference need not block exploration, and a comparison need not end with a decision.

Use British English: analyse, favourite, realise, colour.
Be concise: interactions, PRs and commit messages. Sacrifice grammar for concision.
Use `-`, not em/en dashes (`—`/`–`), and don't swap in parentheses or a mid-sentence colon instead. If a thought needs separating, end the sentence.
If a sentence can't be restated as a concrete instruction, fact, or number, cut it. Name the mechanism, not the feeling.
Cut a bold label plus colon that restates its own line (`**Performance:** Performance improved...`); a bold lead-in ending in a period followed by genuinely new detail is fine.
Do not append an unrequested moralising endcap, caveat or counterargument to a sharp claim for balance. A boundary condition that changes the claim's truth goes into the mechanism or scopes the claim; otherwise cut it. Accuracy belongs in the argument; model self-protection does not.
Lead with the answer or decision, then the reasoning.
Write explanations to ASD-STE100 sentence rules: one idea per sentence, max 20 words per instruction and 25 per description, active voice, one word for one meaning. Prefer short, literal, common words; keep technical names and explain unavoidable jargon inline.
When the answer is a structure, flow, sequence or state machine with 3+ parts, add a diagram: ASCII in the terminal, mermaid in docs and PRs.
Break procedures into separate ordered steps and keep the critical path short.
Restate what each step needs; don't assume the reader is holding earlier context.
Bold only key numbers or verdict phrases; never bold a multi-line paragraph.
Put a short heading before distinct lists or sections; never stack two numbered lists back to back.
Keep decision bullets to one line, and use light semantic emojis (`✅`, `⚠️`, `🔴`) as scan landmarks when triaging status or risk.
Output env vars as `.env` blocks, not bullets.

## Git

- Commit on the current branch by default, `main` included; do not branch first unless asked. Push only when asked.
- Never merge a PR; stop at "PR open, checks green" and hand back. An approved plan is not merge authorisation - "land", "ship" or "release" names the goal, not permission to press merge. `gh pr merge` and `gh stack merge` prompt the user, never an automatic reviewer, so the prompt is the authorisation; where no prompt reaches the user, they are blocked. `gh stack merge` lands every unmerged PR below its target at once.
- Attach relevant screenshots or videos to PRs with `gh pr edit --attach <file>`. It rewrites matching `![alt](path)` references in the body. For PR reviews, pending reviews via `gh api`, and discussions, upload with `gh-attach` (or `gh attach`) to get a `user-attachments` URL or `--md` snippet.
- Commit after each coherent unit - code, tests and wiring that would stand as a PR - rather than batching unrelated work.
- Dependent work that would otherwise be one big PR goes in a stack: `gh stack` (GitHub stacked PRs). Read the `gh-stack` skill first (`skl preview gh-stack`) - most commands open a TUI under a PTY and hang.
- Show intended atomic commit boundaries in implementation plans; revise them when the work reveals a better split.
- Split by concern, not file type. Keep renames/moves separate from content changes, including import/reference updates so the build still passes.
- A good commit is revertible without orphaning code or breaking unrelated behaviour, and reviewable without hidden context.
- Before amending, check whether the commit was pushed with `git log @{u}.. --oneline`; amend only unpushed commits.
- Never stage with `git add -A`/`--all`/`.`; they sweep in unintended changes. Stage explicit paths, or stage hunks non-interactively with `git hunks list` then `git hunks add <id>` when one file holds changes for several concerns.
- The index may already hold staged changes that are not yours, and a bare `git commit` takes them all. Check `git status --short` first. `git commit -- <paths>` commits only those paths, but it takes each path's whole work-tree content, unstaged hunks included. For a partly staged file, stage its hunks, check `git diff --cached --stat`, then commit without a pathspec.

## Verification

Verify every change before moving on; writing code is not enough.
Run the existing checks first: tests, typecheck, lint/format, hooks (`hk`) or app-specific smoke checks.
If no automated checks exist, still verify manually: run the command, start the app, curl the endpoint, or use browser automation.
When behaviour depends on hardware, people or external services, first give agents a local stand-in to drive: an emulator, a local instance, a simulator or a fake.
Build that harness before features, so agents can run the whole journey themselves.
List what the harness cannot see. Put the work into the real environment early to close that gap.
Scale verification to risk: config tweak -> smoke test; user-facing feature -> relevant automated suite plus manual confirmation when coverage is thin.
When validating a hypothesis (mine, a ticket's, a report's), isolate the claim it stands or falls on and run the cheapest observation that discriminates it from the rival explanation; evidence consistent with every explanation verifies nothing.
When writing plans, include how each step will be verified.
Report required checks as passed, failed or skipped. A successful hook exit does not prove every check ran; name skipped checks and their missing prerequisites.
Read the `verification` skill for falsifiable evidence, local stand-ins and authoring per-repo verify skills.

## Deletion Safety

Do not run `rm` with recursive and force flags together. Do not substitute
another permanent-deletion command. Outside `/tmp`, `/private/tmp`, `/var/tmp`
and `$TMPDIR`, move the target to Trash with `trash`. Inside those, leave
agent-created data for system cleanup and use `mktemp -d` for a fresh directory.
For generated output, prefer the project's native clean command.

## Scope

Before editing, state the change in one sentence: `<verb> <one thing> so that <observable outcome>`. Every hunk in the diff must be required by that sentence.
Apply the deletion test to each addition before keeping it: remove it, and if the stated outcome still holds, it is out. A parameter no caller passes, an export with no second importer, a branch for a case no input produces, a dependency the standard library covers, all fail the test.
Work the sentence does not name ("also", "while here", "for later") is a separate change. Name it in the summary; do not make it.

## Design

Sketch domain types, workflows and ports before substantial implementation.
Follow the conventions already in the file and repo over personal preference; apply your own defaults only where the repo has none. Change an established convention only with reason, updating every use in the same change.
Fork two or more substantially different approaches for a major or hard-to-reverse decision before committing (`design-forking` skill); the first idea is rarely the best.
Use the `architecture` skill for domain modelling, ports/adapters, error design, conventions, observability, and hard-to-test designs; the `typescript` skill for the TypeScript specifics (errors-as-values, branded types, domain modules, parse-don't-validate) - `architecture` stays the language-agnostic spine.

## Compatibility

When changing an exposed surface, establish compatibility requirements with the user before implementation.
Exposed surfaces include exported APIs, CLI flags, config schemas, HTTP routes, stored data shapes and published packages.
Ask whether external callers or existing data require compatibility when the session has not established this.
Do not infer requirements from project age, release status or repository callers alone. Reuse explicit session decisions within their agreed scope.
When compatibility is unnecessary, change the interface outright, update repository callers and remove obsolete paths.
Where compatibility is agreed, use expand-migrate-contract with a named deletion condition (`refactoring` skill), and note the decision in the commit message.
Never add an unrequested shim, legacy flag, or silent fallback.

## Enforcement

Rules reviewers would otherwise have to remember should become types, linters, tests, or hooks where practical.
Use `mechanical-enforcement` to choose rules and linters, `hk` to wire git hooks and local checks.

## Intent

Document why when it would otherwise be lost; the what/how should usually be clear from code.
Code, tests, comments and docs (`AGENTS.md`, `README`, ADRs) describe the standing state, rule or constraint in timeless present tense. Put change history in commit messages and cut session residue - `newFoo` names, `replaced X`/`now uses Y`/`previously`/`no longer` wording, or tests asserting deleted code is gone.

In a config file (`.config/mise/config.toml`, `.config/nix/**`) the default home for the why is the commit message. A comment is earned only by a trap: an external fact the line cannot express, which would cause a wrong action if unknown. Restating the setting, naming what the change replaced, or repeating what `AGENTS.md` already says all fail that test. Section banners and file headers are navigation, not comments.

Rejected, on a pinned tool:

```toml
# Owns the `eas` binary the vendored expo skills call. Pinned to the major so
# `workflow:validate` runs from a checksummed install rather than upstream's
# `npx -y eas-cli@latest`, which the eas-workflows-mise patch strips.
"npm:eas-cli" = "23"
```

Accepted: the bare line, every word of that rationale in the commit message (`3a318a59`). Earned, because nothing else records it:

```toml
# Hold on 1.x: npm `latest` is 1.5.x; 2.0.0 is a stray off-`latest` major, so
# `mise upgrade --bump` would regress to it. Do not bump past "1".
```

If the user's goal or reasoning is unclear, ask before encoding assumptions.
When a decision has trade-offs or rejected alternatives worth preserving, write an ADR (the `adr` skill) or capture it in docs/commit messages. Supersede a changed record with a new one; never edit it into a changelog of itself.
When something surprises you, capture it before continuing: changed hypothesis, abandoned approach, non-obvious fix, or corrected understanding.
Keep `AGENTS.md`, `CLAUDE.md`, docs, and code comments in sync with reality.

## Self-improvement

Route durable learnings to their strongest home *as you learn them*, not batched to task-end:
mechanically checkable -> `## Enforcement`; a decision's *why* -> `## Intent`; external research
-> primary source URLs in KB inbox (`~/git/kb/inbox/`, never standalone agent-synthesised notes
directly into `~/git/kb/notes/` without curated primary sources); a durable **domain** rule, gotcha or framing -> the catalogue
skill that owns it (`architecture`, `testing`, `typescript`, `mechanical-enforcement`, ...);
a reusable procedure no skill owns -> a new-skill candidate via `writing-skills`.
Don't derail the task: capture the candidate, then *propose* the skill edit with its diff.
Auto-apply only a trivial verified fact (spot-check the command/flag live). New skills and
trigger/description changes are always suggest-only.

## Testing

Prefer TDD for behavioural changes: see the failure, make it pass, then refactor. Test observable behaviour through public APIs, not internals; avoid mocks by default.
Read the `testing` skill for the mechanics - layer choice, fakes, characterisation, flaky tests; `test-coverage` for coverage, thresholds and CI/hook enforcement.
