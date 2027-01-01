# GitHub Actions Traps and Telemetry

Concrete failure modes, accounting gotchas, and safe patterns for GitHub
Actions speed and cost work.

## Contents

- [Billing and telemetry accounting](#billing-and-telemetry-accounting)
- [Job packing and whole-minute rounding](#job-packing-and-whole-minute-rounding)
- [Cache storage caps and key hygiene](#cache-storage-caps-and-key-hygiene)
- [Concurrency and cancellation hazards](#concurrency-and-cancellation-hazards)
- [Path classifiers and rename safety](#path-classifiers-and-rename-safety)
- [Runner sizing and architecture switches](#runner-sizing-and-architecture-switches)

## Billing and telemetry accounting

- **Query monthly billing endpoints, never year aggregates.** Org-level
  year-aggregate billing responses can distort or truncate attribution across
  repos. Query `/orgs/{org}/settings/billing/usage?year=YYYY&month=MM` per
  month and sum against the org's actual monthly compute pool before claiming
  cash savings.
- **Avoid the rerun-ID inflation trap.** When computing billed minutes from
  `/actions/runs/{id}/jobs`, each `Re-run failed jobs` attempt re-emits
  previously passed jobs with different metadata or overlapping timestamps.
  Deduplicate jobs by `(name, started_at, completed_at)` where
  `runner_name != null`, then sum `ceil(duration_seconds / 60)`.
- **Separate gross rate from net cash.** Standard 2-core Linux, `ubuntu-slim`,
  and ARM64 runners draw from GitHub's unified compute pool at different
  per-minute rates (check GitHub's live Actions billing docs for current
  multipliers before quoting dollar figures). Calculate both pool headroom and
  net cash impact.

## Job packing and whole-minute rounding

- **Measure whole-minute rounding tax explicitly.** GitHub bills every VM job
  in whole-minute ceilings (`ceil(seconds / 60)`). A 7-second micro-job costs
  1 full minute (8.6x tax). High `<60s` job share is a stronger signal than
  slow individual tests.
- **Fold micro-jobs into parent VMs only when permissions and secrets match.**
  Good fold targets: LFS validation, coverage upload/commenting, preview URL
  commenting, and matrix fanouts that loop 100 tiny repos in 7s each (collapse
  into 1 sequential loop on `ubuntu-slim`).
- **Never fold across security or secret boundaries.** Keep production and
  staging deploy jobs in separate jobs when they bind different GitHub
  Environments, and keep read-only workflows at `permissions: { contents: read }`
  rather than elevating them to fold a PR-comment step.

## Cache storage caps and key hygiene

- **Watch the 10 GiB per-repo cache ceiling.** Once a repo crosses 10 GiB,
  GitHub evicts caches aggressively, causing silent cold-cache storms on every
  PR. Check `/repos/{owner}/{repo}/actions/cache/usage` first.
- **Seed shared caches from `main`, restore read-only on PRs.** Writing a new
  `.next/cache` or build cache keyed by `github.sha` on every PR push fills
  10 GiB in days. Seed caches on `main` pushes (`actions/cache` save) and use
  `actions/cache/restore` on PRs so PRs benefit from warm caches without
  evicting `main`'s baseline.
- **Always include `-${{ runner.arch }}` and OS alignment in cache keys.**
  Un-arch-keyed caches poison `.venv`, `pnpm` native addons, or Playwright
  binaries when piloting ARM64. Align `main` and PR runner OS images (for
  example both `ubuntu-24.04`) so `main` actually warms PR caches.
- **Include every real build input in content-hashed cache keys.** When
  skipping a build on cache hit (such as Storybook static assets), audit every
  imported global stylesheet (for example `src/app/(frontend)/globals.css`) so
  CSS-only edits never publish stale cached styles.
- **Set explicit `retention-days` on short-lived artifacts.** Coverage and
  Playwright report artifacts rarely need the 90-day default; set
  `retention-days: 7` (or `1` for intermediate coverage handoffs).

## Concurrency and cancellation hazards

- **The label-storm cancellation bug.** On workflows triggered by
  `pull_request: types: [..., labeled]`, workflow-level `concurrency` with
  `cancel-in-progress: true` cancels an in-progress run whenever anyone adds
  an unrelated label (such as `size:xs`), and the new run's job then skips on
  `if: github.event.label.name == 'preview'` - leaving the PR stuck with no
  active deploy. Move `concurrency` onto the job itself so skipped jobs never
  enter the concurrency group.
- **Include environment in manual/reusable concurrency groups.** Key parallel
  E2E or deploy groups by app, environment (`${{ inputs.environment || 'sandbox' }}`),
  and PR/ref so two manual runs targeting `dev` and `sandbox` do not cancel
  each other.
- **Never cancel locking infrastructure or shared-sandbox serial E2E.**
  - Add `-lock=false` to Terraform PR `plan` workflows before enabling
    `cancel-in-progress: true`, or a cancelled run leaves a stale DynamoDB
    state lock.
  - Keep `.serial` shared-sandbox E2E suites in a dedicated job with
    `cancel-in-progress: false` (and `queue: max` where supported) rather than
    workflow-level cancellation.
- **Never put `github.run_id` inside a concurrency group key.** Every run has
  a unique `run_id`, which silently disables cancellation completely.

## Path classifiers and rename safety

- **The rename-blind path gate.** Default `git diff --name-only` detects
  renames and prints only the destination path: moving `src/app/page.tsx` to
  `docs/example.tsx` prints only `docs/example.tsx`, tricking a path gate into
  skipping app checks even though a route was deleted. Default Git quoting
  also wraps non-ASCII filenames in quotes, breaking glob matches. Always use:

  ```bash
  while IFS= read -r -d '' file; do
    classify_path "$file"
  done < <(git diff --no-renames --name-only -z HEAD^1 HEAD)
  ```

- **Fail closed when merge-base parents are missing.** On `pull_request`
  merge commits (`fetch-depth: 2`), verify both `HEAD^1` and `HEAD^2` exist;
  if either is missing, enable all checks rather than skipping.

- **Catch reverted code on `synchronize` preview gates.** When skipping
  `Deploy Preview` because `HEAD^1..HEAD` touches only ignored docs, a
  `synchronize` push may have just reverted an earlier app change, leaving
  stale app code deployed. On `synchronize` when `should_deploy` is still
  false, also classify `repos/${GITHUB_REPOSITORY}/compare/${before}...${after}`
  (failing open if unavailable or at the 300-file Compare API cap).

- **Preserve required check names.** Use step-level gating inside the required
  job (or a fail-closed aggregator job that fails when upstream jobs skip
  unexpectedly) rather than skipping required jobs outright, and use
  expand-migrate-contract before renaming any branch-protected check.

- **Do not adopt Merge Queue blindly for stacked PRs.** Audit whether burn
  comes from pre-merge catch-ups or mid-life restacks and same-SHA
  double-fires; check for `merge_group` incompatibilities (such as
  `dorny/paths-filter` failing without checkout) before enabling it.

## Runner sizing and architecture switches

- **`ubuntu-slim` limits.** Best for housekeeping crons, API-only cleanup
  scripts, and lightweight static scans. Do not use it for Docker/LocalStack
  workloads (no Docker daemon) or jobs near its 15-minute hard cap.
- **ARM64 and larger runners.** Add `-${{ runner.arch }}` to cache keys first.
  Exclude any deploy job that builds host-native binaries targeting x86_64
  production runtimes (for example Python Lambdas built with host `pip`).
- **Avoid `curl --data "$payload"` on bulk API payloads.** Linux caps each
  `argv` entry at 128 KiB (`MAX_ARG_STRLEN`). Pipe bulk JSON payloads (such
  as 1,000-key R2 deletes) over stdin with `printf '%s' "$json" | curl ... --data-binary @-`.
- **Verify Cloudflare/API pagination fields against live docs.** Do not assume
  `result_info.total_pages` exists (for example D1 `list` returns `count`,
  `page`, `per_page`, and `total_count`). Collect all candidate IDs across
  pages before deleting so deletions do not shift subsequent pages.
