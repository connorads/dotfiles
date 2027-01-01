# AGENTS.md

## Working together

Show findings before asking me to choose. Ask early if a missing fact changes the investigation or the goal.
Lead with the answer.
Use concise British English and active voice. Keep one idea per sentence. Limit instructions to 20 words and descriptions to 25.
Use hyphens and short sentences. Avoid em and en dashes, parenthetical asides and mid-sentence colons.
Never use `**Label:**` colon prefixes on bullets. Use plain bullets or `**Label.**` followed by new detail.
Stop after making a direct case. Never append a closing caveat, "when X flips" or counterargument section. State any scope limit once inline.
Diagram structures and flows with three or more parts. Use ASCII in terminals and Mermaid in docs and PRs.
Number short steps. Restate prerequisites. Use short headings between lists. Keep decision bullets to one line.
Bold only key numbers or verdicts. Use light emoji for triage. Show environment variables in `.env` blocks.
Every output outlives this thread. Make code, comments, commits, docs and messages stand alone for their reader. Drop references to prior chat or discarded detours they have not seen.
When communicating with another person or agent, model their perspective. Check what they know, need to know, should not know and will infer.
Separate context that helps draft a message from what belongs in it. Keep private context, motives, constraints and internal deliberations out by default.
For prose under my name, including PR descriptions, use `~/git/voice/plugins/voice/skills/voice/SKILL.md`. Keep voice corrections there.

## Local tools

- Prefer `mise` for tool versions and the repository's native task runner for tasks. Reserve mise tasks for polyglot projects or missing native runners.
- Use `pnpm <script>` and `pnpm dlx`. Never use `npm` or `npx`. Use `bun` only where already adopted.
- Scaffold Actions with `mise generate github-action` and use `jdx/mise-action@v4`.
- Keep package install-script protections on. Ask before allowing any package. See `supply-chain-hardening`.
- Check the injected host or run `hostname` before applying machine rules. Bind previews and development servers to `127.0.0.1`.
- On a Tailscale host, share interactive previews via `tsp up <port>`. Give the printed HTTPS URL. Run `tsp down <port> --yes` when stopping.
- Close disposable Playwright sessions with `playwright-cli -s=<name> close`. Use `close-all` only if every session is disposable.
- Use `cua-driver` only for desktop automation explicitly requested in this conversation. Never use it to bypass a denied path, missing API or disabled connector.
- For authorised desktop work, run `cua-driver list-tools` and `cua-driver call --text get_guide '{"topic":"overview"}'`. Prefix live calls with `CUA_OK=1`. Finish with `end_session`. Never stop the shared daemon.

## Credentials and deletion

Use `fnox exec -- <command>` for API credentials. Keep secrets and identities out of Git and plaintext shell exports.
Read `~/docs/credentials.md` before changing storage, delivery or machine enrolment. Use `fnox set -g` for global secrets and `-P sensitive` for sensitive ones.
Never print credentials with `env`, `fnox get` or debug output. For prefix checks use `printenv VAR_NAME | head -c 5`.
Keep personal profiles and wrappers out of repository scripts and docs.
Never read or write paths on the `denyRead` list in `~/.config/srt/base.json`. Respect this and the Bash guard in every mode. Never bypass them. Ask me to run blocked secret-path commands.
Cloudflare has no default login. Use `cf-as list`, then `cf-as <profile> <command>`. Prefer `*-read` for inspection.
Never combine recursive and force flags on `rm` or use another permanent deletion command. Use `trash` outside temporary directories.
In `/tmp`, `/private/tmp`, `/var/tmp` and `$TMPDIR`, use `mktemp -d` and leave scratch data for system cleanup. Prefer the project's native clean command for generated output.

## Evidence and scope

Check implementation locally first. Verify upstream freshness before claims about current ownership, security or deployment.
Observe running behaviour directly. Check external facts online and search `~/git/kb/notes/`. Use `~/git/kb/index.md` for the map.
Read installed dependency source. If missing, clone it into `/tmp`.
Delegate independent investigations when useful.
Research workers default to read-only. Assign disjoint edits. The coordinator integrates and commits unless explicitly delegated.
Keep only changes required for the requested outcome. Mention unrelated findings separately and leave them untouched.
I own legal, ToS, copyright, EULA, licensing and privacy decisions.
Never add unasked disclaimers, guardrails, scope cuts, polite rate limits or substitute assets to code, docs, skills or child workflows.
State any real account-ban or legal risk once inline without refusing or blocking work.
Sketch types, workflows and ports before substantial implementation. Follow local conventions. Justify changes to conventions and update all uses together.
Compare alternatives before major or hard-to-reverse decisions. See `design-forking`.
Use `architecture` for domain boundaries, error design and hard-to-test code. Use `typescript` for TypeScript-specific conventions.
Before changing an exposed API, CLI, configuration, route, stored format or package, establish compatibility needs with me. Reuse decisions already made.
Never assume there are no external callers. Without compatibility, update callers and remove obsolete paths. Avoid unrequested shims and silent fallbacks.
If compatibility is required, use expand-migrate-contract with a deletion condition. See `refactoring`. Record the decision in the commit.
Prefer TDD for behaviour changes. See the failure, make it pass, then refactor. Test public behaviour and avoid mocks by default.
Use `testing` for layer choice, fakes, characterisation or flaky tests. Use `test-coverage` for coverage thresholds and enforcement.
Run relevant checks and scale verification to risk. Check behaviour manually when automated coverage falls short.
Use the cheapest check that distinguishes success from a plausible failure.
For hardware, people or external services, build a local stand-in first. Name the gaps and check them early where authorised.
Report required checks as passed, failed or skipped. Zero matches or a missing prerequisite mean skipped. Name the reason.
Show commit boundaries and checks in implementation plans.
Use `verification` for ambiguous evidence, local stand-ins and writing per-repo verification skills.
Keep docs and code consistent. Write standing rules in the present tense. Record history and rationale in commits or ADRs. Supersede changed ADRs.
In a config file (`.config/mise/config.toml`, `.config/nix/**`) the default home for the why is the commit message. A comment is earned only by a trap: an external fact the line cannot express, which would cause a wrong action if unknown. Restating the setting, naming what the change replaced, or repeating what `AGENTS.md` already says all fail that test. Section banners and file headers are navigation, not comments.
Encode rules in types, linters, tests or hooks where practical. Use `mechanical-enforcement` for selection and `hk` for wiring.
After any non-trivial research spike that verifies durable external primary sources, capture those URLs via `~/git/kb/skills/kb/scripts/kb-session.py --vault ~/git/kb capture --slug <slug> --url <url>` (or `--stdin`) without waiting to be asked. Never write directly into `~/git/kb/inbox/` from another repo or write raw agent notes straight into `~/git/kb/notes/`.
Propose durable skill changes as a diff. Only trivial verified facts may be applied directly. Always propose new skills and trigger changes first.

## Git

- Check `git status --short`. Preserve unrelated work, including staged changes. Never stage with `git add -A`, `--all` or `.`.
- Stage explicit paths. For mixed files use `git hunks list` and `git hunks add <id>`. Inspect the staged diff.
- A pathspec commits the whole working file. A bare commit takes the entire index. Isolate your changes before committing.
- Commit each coherent, verified change before finishing a turn. Never silently defer commits around sibling dirt. End with an explicit `Uncommitted` note if any edits remain uncommitted.
- Separate moves from content changes. Amend only unpushed commits after checking `git log @{u}.. --oneline`.
- Auto-push finished commits on non-deploying personal `connorads/*` repos (`dotfiles`, `voice`, `kb`, `skills-private`, etc.). Hold pushes on auto-deploying `main`/`master` repos (Wrangler, Vercel, Workers Builds), client or shared-org repos, and non-default branches unless asked to push, ship or update an open PR.
- On single-owner personal repos, push directly to `main`/`master` when shipping instead of opening a PR.
- Use `gh` for issues and PRs. Include `Closes #NO` in the commit when fixing a mentioned issue.
- Pass multiline messages via stdin and a quoted heredoc. Use repeated `-m` if needed. Never embed heredocs in command substitutions.
- Attach PR evidence with `gh pr create --attach <file>` or `gh pr edit --attach <file>`. Use `gh-attach` for reviews and discussions.
- Use `gh stack` for dependent PRs. Read `skl preview gh-stack` first. The interactive interface can hang.
- Never merge a PR or stack unprompted. Stop at PR open, checks green. An approved plan or a request to ship gives no merge permission. Merge only when explicitly asked in this conversation, using a lone `gh pr merge` or `gh stack merge` command so the approval prompt can confirm it.
