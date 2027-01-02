# Reproducing frictions on BB `main`

Read this reference when verifying a bug or parity gap against live BB source
before filing an upstream issue.

## Checkout and hygiene

Create a temporary shallow clone in `/tmp` via `mktemp -d`:

```sh
WORKDIR=$(mktemp -d /tmp/bb-audit-XXXXXX)
gh repo clone get-bb/bb "$WORKDIR/bb-main" -- --depth 1
```

Record the exact `HEAD` commit SHA (`git -C "$WORKDIR/bb-main" rev-parse HEAD`)
for issue permalinks. Revert every temporary test edit right after the test
runs (`git checkout -- <path>`) so the checkout stays clean.

A built BB checkout takes several gigabytes on disk. Trash the temporary
folder (`trash "$WORKDIR"`) as soon as verification and filing finish. Never
use `rm -rf`.

## Running targeted vitests gently

Run vitest repros sequentially against single files and `-t` filters rather
than full workspace suites so the machine stays responsive:

```sh
# App / composer / UI tests
pnpm --filter @bb/app exec vitest run <test-file> -t "<repro name>"

# Server HTTP / service / plugin-host tests
pnpm --filter @bb/server exec vitest run <test-file> -t "<repro name>"

# Bundled Workflows plugin tests
pnpm --filter bb-plugin-workflows exec vitest run --config vitest.config.ts <test-file> -t "<repro name>"
```

## Verified workspace gotchas

- **Test at the outer boundary.** An inner helper can throw an error or
  timeout that an outer runtime deadline, guard, or middleware preempts. Test
  through the HTTP route, `createComposerHandleBinding`, or runtime handler
  rather than calling private helpers in isolation.
- **Server plugin tests.** Pass `bundledPlugins: []` when calling
  `createPluginService` in isolated server tests; otherwise startup attempts
  to build every bundled plugin in the monorepo.
- **Bundled plugin vitests.** If a bundled plugin test (such as
  `plugins/workflows`) fails to resolve `@get-bb/plugin-sdk` runtime imports,
  build the SDK package first:

```sh
pnpm --filter @get-bb/plugin-sdk run build
```

- **Do not rely on local plugins being innocent.** Confirm the bug reproduces
  in stock BB source or a minimal test fixture with no local plugins loaded
  before attributing it to BB.
