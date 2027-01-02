---
name: bb-friction-triage
description: >-
  Logs, audits, reproduces, retires, and files upstream issues for BB SDK,
  app, provider, and CLI frictions in sdk-frictions.md. Use when recording
  a new BB gap or workaround, sweeping frictions after a BB upgrade,
  verifying whether a BB bug reproduces on main, challenging a BB feature
  ask before opening a get-bb/bb issue, or retiring a workaround after BB
  ships a fix. Not for general BB CLI operations (use bb-cli) or building
  local plugins (use bb-plugin-authoring).
---

# BB friction triage

> **Does this friction survive live BB `main`, closed PR precedent, and an
> outer-boundary repro - or should it be narrowed, kept local, or archived?**

Treat every friction entry as a hypothesis until checked against live BB
`main` and issue history. Most unconfirmed entries either already work in BB's
newer plugin API, contradict an intentional design decision, or shrink to a
much smaller upstream bug once tested.

## Logging a friction

1. Search both `~/src/bb-plugins/docs/sdk-frictions.md` and
   `~/src/bb-plugins/docs/sdk-frictions-archive.md` before adding an entry.
   Extend an existing entry instead of duplicating it, and never re-add an
   archived pattern unless the failure changed.
2. Follow the entry schema at the top of `sdk-frictions.md` (the single source
   of truth for fields).
3. Write `Scenario` as one plain-English, public-safe sentence describing the
   user workflow that failed - not the internal SDK field or API you wished
   existed. Because `dotfiles` is public, keep private workspace details and
   security bugs out of the log; put only an opaque `@thread:thr_...` ID in
   `Evidence` when private context exists.
4. Separate observed behaviour (`Symptom`) from guesses. Only tag `Verified`
   as `(repro)` after running a failing test or live check.
5. Set `Impact` honestly (`daily`, `weekly`, `occasional`, `spike`, `cosmetic`)
   so triage can separate recurring blockers from abandoned spikes.
6. Validate after every edit:

```sh
node ~/src/bb-plugins/scripts/check-frictions.mjs
```

## Auditing and retiring

Query the log instead of writing ad-hoc parsers:

```sh
node ~/src/bb-plugins/scripts/check-frictions.mjs list --unfiled
node ~/src/bb-plugins/scripts/check-frictions.mjs list --impact daily,weekly --status open,partial
node ~/src/bb-plugins/scripts/check-frictions.mjs list --stale-days 30
```

For every candidate entry:

1. Search `get-bb/bb` open **and** closed issues and PRs (`gh issue list -R get-bb/bb --state all` and `gh pr list -R get-bb/bb --state all`). Closed PRs often reveal deliberate policy choices or partial fixes.
2. Check BB `main` across **both** the v1 SDK (`@get-bb/plugin-sdk`) and the v2 plugin API (`@get-bb/plugin`). Do not file v1 requests for gaps already solved in v2.
3. When BB fixes a friction, move the entry to `## Ready to retire` with `Status: ready-to-retire`. Delete the local plugin workaround in its own verified commit, then move a one-line summary to `sdk-frictions-archive.md`.

## Gate before filing upstream

Bugs and feature asks require different proof:

- **Bugs and parity gaps.** Reproduce on BB `main` at the **outer caller
  boundary** (HTTP route, composer handle, runtime dispatch, or live UI), not
  just an internal helper whose failure mode an outer timeout or guard masks.
  When reproducing or running vitests against BB source, read
  [references/bb-main-repro.md](references/bb-main-repro.md).
- **Feature asks and architectural proposals.** Run an adversarial check
  trying to falsify the need to file: check closed PR precedent, check v2
  coverage, inspect the actual local plugin workaround to judge real pain vs
  bloat, and strip bundled asks down to one minimal ask or `DROP`. For
  non-trivial or multi-part asks, run a dual-model review workflow before
  drafting.

## Filing on `get-bb/bb`

1. Match BB's `docs/filing-issues.md` structure and cite code with commit-SHA
   permalinks (`https://github.com/get-bb/bb/blob/<sha>/<path>#L<n>-L<m>`),
   never mutable `main` links.
2. End every agent-authored issue or comment with `> AGENT GENERATED`.
3. Lint issue prose with the user's voice Vale config when available
   (`command -v vale`), keeping issues crisp and free of implementation essays.
4. Present each draft for explicit human sign-off before running
   `gh issue create -R get-bb/bb --title ... --body-file -` with a quoted
   heredoc.
5. After filing, update the entry in `sdk-frictions.md` to `Status: tracked`,
   `Upstream: exact [#NNN](...)`, and `Verified: YYYY-MM-DD, BB main <sha> (repro)`,
   then validate with `check-frictions.mjs`.
6. Check automated repro bot follow-ups (such as `bb-slop-cop`). If a bot
   reports a partial repro, re-check the outer boundary and edit the issue in
   place rather than leaving an overstated claim up.

## References

| When the task involves… | Read |
|---|---|
| Cloning BB `main` to `/tmp`, running targeted app/server/plugin vitests, and cleaning up | [references/bb-main-repro.md](references/bb-main-repro.md) |
