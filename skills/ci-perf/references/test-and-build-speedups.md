# Test Suite and Build Speedups

Practical patterns, 2-vCPU CI calibrations, and verification gates for speeding
up JavaScript, TypeScript, Playwright, and Python test and build pipelines.

## Contents

- [Vitest and frontend test suites](#vitest-and-frontend-test-suites)
- [Playwright E2E and browser setup](#playwright-e2e-and-browser-setup)
- [Monorepo builds, Turborepo, and frameworks](#monorepo-builds-turborepo-and-frameworks)
- [Linting, typechecking, and pre-commit hooks](#linting-typechecking-and-pre-commit-hooks)
- [Docker and throwaway test databases](#docker-and-throwaway-test-databases)
- [Python and local service stand-ins](#python-and-local-service-stand-ins)
- [Mandatory proof checks](#mandatory-proof-checks)

## Vitest and frontend test suites

- **Disable build-only Vite plugins in test mode.** Gate `sentrySvelteKit()`,
  `tailwindcss()`, `devtoolsJson()`, and Cloudflare `initOpenNextCloudflareForDev()`
  behind `mode !== 'test'` (or explicit Vitest/Storybook CLI guards). When
  guarding by `process.argv[1]`, match the exact CLI entry suffix under
  `node_modules/` rather than a loose substring like `/storybook/` that
  false-matches a checkout directory named `storybook`.
- **Split pure-node specs from jsdom/browser and mocked specs.** Pure-node
  specs without `vi.mock` run dramatically faster under `environment: 'node'`,
  `pool: 'threads'`, and `isolate: false`. Keep `vi.mock`-heavy or
  module-mutating files in a separate `isolate: true` project so shared state
  never leaks.
- **Set `maxWorkers: 2` explicitly on 2-vCPU CI.** Recent Vitest defaults can
  drop to 1 worker on 2-core runners, leaving half the VM idle, while too many
  Jest or Vitest workers on small runners trigger OOM kills (workers dying with
  no failed assertion). Verify thread pool safety per package; if a dependency
  exhibits thread-worker bleed, keep `forks` for that package only.
- **Check barrel-file import tax.** Large `index.ts` re-export barrels pull the
  whole app into every spec; measure import time separately from assertion time
  and import concrete modules where barrel loading dominates.
- **Eliminate real sleeps and repeated expensive setup.** Replace real
  debounce timers with tightly scoped fake-timer windows and
  `userEvent.setup({ delay: null })`. Reuse immutable auth users/JWTs in
  `beforeAll` instead of lowering `passwordHashIterations` (which can break
  security tests or framework minimum-iteration validators).
- **Keep `testTimeout` realistic for 2-vCPU jsdom.** Tight `2000ms` client
  timeouts pass on an Apple Silicon laptop and flake on 2-vCPU CI; verify
  client jsdom tests on a real runner before keeping sub-default timeouts.
- **Audit duplicate test execution.** Helper files named `*.spec.ts` or
  `*.test.ts` and overlapping Vitest project globs silently run tests twice.
  Verify exact unique test counts before and after every config change.

## Playwright E2E and browser setup

- **Cache `~/.cache/ms-playwright` keyed by OS, arch, and exact Playwright
  version.** Skip `playwright install` on cache hit, install `--only-shell`
  when only headless Chromium is needed, and drop `--with-deps` on runner
  images (`ubuntu-24.04`) that already ship the required system libraries.
- **Pack single-file E2E matrices.** Spawning one VM per spec pays setup and
  whole-minute rounding tax on every file. Split into one packed `e2e-parallel`
  job (`--workers=2` on 2-vCPU CI) and one mutexed `e2e-serial` job
  (`--workers=1`, `cancel-in-progress: false`) for shared-state `.serial`
  specs. Keep `retries: 0` on `.serial` specs so a mid-test failure never
  retries against half-mutated sandbox state.
- **Remove CLI flag overrides in `package.json` scripts.** A script like
  `playwright test --reporter=html` overrides `reporter` in
  `playwright.config.ts`. Keep reporter, timeout, and retry policy in one
  place (`playwright.config.ts`), with `open: 'never'` on HTML reports in CI.
- **Block external third-party hosts at `BrowserContext` level.** Aborting
  analytics and widget hosts (GTM, HubSpot, Trustpilot) eliminates multi-second
  network stalls whilst preserving test-level route mocks.
- **Guard reused build databases with a migrations hash.** If an E2E runner
  copies an already-migrated local build DB (`E2E_SKIP_BUILD=1`), compare a
  stored `src/migrations` SHA-256 hash against the current migrations before
  reusing it, and watch inherited `NODE_OPTIONS` (for example Playwright
  scripts setting `--no-experimental-strip-types` will break a child `.ts`
  helper unless overridden).
- **Use unique per-run identifiers against shared sandboxes.** Plus-addressed
  emails (`user+e2e-${Date.now()}-${rand}@...`) prevent cross-run collisions.

## Monorepo builds, Turborepo, and frameworks

- **Delete genuinely unused package builds.** If an internal UI package
  exports raw `./src/index.ts` with zero `./dist` consumers, delete its build
  step and replace `dependsOn: ["^build"]` with Turborepo's zero-execution
  `transit` node (`"transit": { "dependsOn": ["^transit"] }`,
  `"dependsOn": ["transit"]` on `build`/`check`/`test`) so edits in the UI
  package still invalidate downstream app caches without running a build.
  Verify cache invalidation empirically with `turbo run ... --dry=json` before
  and after editing a file in the upstream package.
- **Never remote-cache builds that inline server secrets.** Frameworks that
  bake `$env/static/private` or server secrets into `.svelte-kit/` or `.next/`
  artifacts turn a shared remote build cache into a secret-exfiltration path.
- **Audit Next.js/OpenNext NFT traces.** Exclude `public/seed/**`,
  `storybook-static/**`, `tests/**`, and `docs/**` from
  `outputFileTracingExcludes` and verify the gzipped worker bundle size and
  zero unintended files in `.next/**/*.nft.json`.
- **Skip duplicate builds and duplicate sourcemaps.** Drop redundant `vite build`
  from PR lint/check jobs when a separate build runs, gate Sentry sourcemap
  uploads on `SENTRY_AUTH_TOKEN` (verify 0 `.map` files emitted without a
  token), and pass prebuilt Storybook assets into deploy scripts instead of
  building Storybook twice.
- **Keep dependency-graph filters fail-closed.** Any custom affected-package
  filter (such as `@acme/ui` symbol reachability) must widen to all apps on
  parse errors, wildcard imports, CSS `@import`, non-literal dynamic
  `import()`, or shared theme/utility edits, backed by unit tests and
  historical commit replay.

## Linting, typechecking, and pre-commit hooks

- **Cache ESLint with content hashing.** Pass `--cache --cache-strategy content`
  and ignore generated artifacts (`payload-types.ts`, `worker-configuration.d.ts`,
  `coverage/`). Move framework-specific lint plugins (like
  `eslint-plugin-storybook`) down to the package that actually has stories.
- **Skip duplicate `tsc` only after a faster checker has already passed.**
  Keep typechecking enabled locally by default; opt in via an explicit env var
  (such as `SKIP_NEXT_TYPECHECK=1`) only inside CI jobs that follow a passing
  `tsgo` or `tsc --noEmit` gate. Profile slow TypeScript builds with
  `tsc --extendedDiagnostics` and `--generateTrace` to catch huge inferred
  types.
- **Keep pre-commit hooks fast and scoped.** Scan staged changes
  (`gitleaks git --staged`), not full repo history, and scope code test gates
  off docs-only commits.

## Docker and throwaway test databases

- **Export BuildKit caches explicitly on hosted runners.** `RUN --mount=type=cache`
  lives on the builder and starts empty on throwaway VMs unless persisted via
  `--cache-to` and `--cache-from` (`mode=max` for intermediate stages).
- **Keep secrets out of Docker build args and avoid QEMU emulation.** Pass
  build secrets with `--mount=type=secret` (build args leak into layer history
  and caches), use `docker compose up --wait` with health checks instead of
  fixed sleeps, and build ARM images on native runners rather than x86 QEMU
  emulation.
- **Migrate once, then clone throwaway test databases.** In Postgres, create a
  template once and clone per worker (`CREATE DATABASE test_1 TEMPLATE base`,
  requiring zero active connections to `base`). For throwaway test databases
  only, disable durability (`fsync=off`, `synchronous_commit=off`,
  `full_page_writes=off`) and count `CREATE/DROP DATABASE` and full-truncate
  cycles per run.

## Python and local service stand-ins

- **Profile before parallelising.** Locate slow tests with
  `pytest --durations=25` and slow imports with `python -X importtime`.
- **Warm `.venv` caches from `main`.** Without a `main` cache warmer, every
  PR's Push #1 suffers a 0% `.venv` cache hit rate.
- **Replace heavy emulators where fidelity holds.** Swapping 60s LocalStack
  boots for lightweight local stand-ins (such as Floci) or session-scoped
  database fixtures cuts per-job wall-clock dramatically; verify full suite
  parity before rolling out.
- **Pack fine-grained pytest matrices and clear credentials.** Packing 10+
  sub-minute test legs into 3-4 balanced legs with `pytest-xdist` (`-n 2` on
  2-vCPU CI; try `--dist worksteal`, or `--dist loadscope` when module fixtures
  are expensive) or duration-based `pytest-split` slashes rounding tax; drop
  empty legs and clear temporary AWS credentials after infra steps.

## Mandatory proof checks

Never merge a speed optimisation that touches test isolation, caching, or
filtering without all four checks:

1. **Parity check.** Exact same (or higher) test count and coverage percentages
   against the clean base commit.
2. **Shuffled-seed run.** At least 3 distinct random seeds passing with 0
   flakes whenever `isolate: false`, `fileParallelism`, or session-scoped
   fixtures are enabled.
3. **Negative fault-injection control.** Deliberately break a real invariant
   covered by the optimised suite, confirm the suite fails, and revert the
   fault.
4. **Live CI observation.** Confirm wall-clock, cache hit/miss behaviour, and
   exit codes on an actual CI runner (not just a local workstation).
