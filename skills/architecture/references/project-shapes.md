# Project Shapes

Read this when starting a new repository or application, choosing a whole-repo
folder or package layout, or deciding how services, host adapters, and test
harnesses fit together. Existing repository conventions beat these defaults
(see `SKILL.md`, Adapt First).
Apply these patterns through the user's domain constraints; do not cite shape
numbers or `project-shapes.md` in user-facing advice.

## Pick a shape by dominant constraint

| Dominant constraint | Default shape | Skip when |
| --- | --- | --- |
| Multi-runtime JS/TS (Node, browser, Workers), zero framework lock-in | **1. Layered Runtime** | Single-server CRUD where Postgres owns durability |
| Many stateful services, scoped lifecycles, typed errors and retries | **2. Effect Service App** | Small scripts or throw-centric ORM codebases |
| Complex business rules, UI, or collaborative state machines | **3. Pure Core / Action Reducer** | Thin I/O plumbing with almost no branching |
| Storage engine, sync/VCS, consensus, or reliability-critical daemon | **4. Deterministic-Port Core** | Fast-pivoting web CRUD with variable schemas |

## 1. Layered Runtime (Plain TS - Pi / Pi Durable style)

```text
packages/
  schema/            # zero workspace deps (leaf)
  telemetry/         # zero workspace deps (leaf)
  core/              # depends only on leaf packages
  runtime/
    src/session/     # plain decorator chain: Cached -> Gated -> Guarded -> Writer
    src/storage/     # narrow Storage interface + per-host adapters
      memory.ts
      sqlite/        # shared SQL + node.ts / cloudflare.ts split
    src/testing/     # runner-independent Proxy conformance suite
  app/               # CLI or HTTP shell composing packages
```

- **Acyclic layers:** Leaf foundations carry zero workspace dependencies so upper
  packages compose strictly downward.
- **Runtime split at exports:** Platform adapters live behind explicit package
  `exports` with runtime conditions where needed (for example `"node"` on
  `./storage/sqlite/node`, emitting `dist/*.js` and `dist/*.d.ts` for published
  packages), never `if (isBrowser)` branches inside core logic. Enforce
  value-import file caps per export subpath in CI so a narrow import cannot pull
  a full barrel.
- **State and failures:** Commit related logs and derived documents in one atomic
  batch. Split local read errors from uncertain writes; fail-close in-memory
  caches on ambiguous commits rather than serving stale state, while keeping
  clean pre-write read failures distinct from in-flight write uncertainty.
- **Testing:** Run one shared behavioural conformance suite against every adapter
  (memory, local SQLite, browser IndexedDB, edge SQLite) instead of per-file
  storage mocks.

## 2. Effect Service App (Domain-Sliced Services)

```text
src/
  <domain>/
    contracts.ts     # Schema types, Schema.TaggedError unions, Context.Service tags
    service.ts       # Layer implementation (captures deps at build; methods carry no R)
    service.test.ts
  platform/          # Driven adapter Layers (DB, HTTP client, queue, clock)
  entrypoints/       # One composition root per process or Worker (single Effect.provide)
```

For Effect v4 module surfaces (`Interface`/`Service`/`layer` self-exports),
`TestService`/`testLayer` fakes, and `kit-effect` Oxlint rules
(`effect-run-at-edges`), follow the `effect` skill.

- **Slice by domain, not mechanism:** Group code as `src/billing/` rather than
  `src/services/` and `src/controllers/`. Keep `contracts/` free of
  implementation imports so cross-worker or cross-package bindings use
  `import type` only.
- **Scoped wiring:** Capture dependencies at `Layer` construction so service
  methods do not leak `R` into callers. Split `ReadDB` and `WriteDB`
  capabilities (coalescing both onto one connection inside a write transaction)
  when write paths call shared read helpers.
- **Error clamping:** Keep expected domain rejections in `E`; use structured
  `Effect.die` for invariant bugs; map both once at the HTTP/RPC boundary into
  one tagged error envelope without losing spans.
- **Isolate discipline:** On serverless Workers, share one module-scoped
  `ManagedRuntime` (and `MemoMap` across cheap/heavy tiers), pass per-request
  connections and contexts as operation arguments, and keep request-bound I/O
  handles (`Deferred`, `RcMap`, open sockets, request-scoped `Effect.cached`)
  out of module-level layers.
- **Testing:** Substitute driven `Layer`s with faithful in-memory fakes
  (preserving real backend limits) plus `TestClock`. When assertions depend on
  background work, inject a steppable worker or an explicit completion signal
  (a counter tracking registered in-flight tasks that defaults to a no-op in
  production) instead of fixed sleeps. Ban module mocking and
  test-to-implementation imports.

## 3. Pure Core / Action Reducer (Wlaschin I/O Sandwich + Foldkit / Livebook)

```text
src/
  domain/            # Algebraic types, smart constructors, zero I/O
  core/              # Pure (state, event) -> { nextState, actions[] }
  shell/             # Loads state -> calls core -> executes actions -> persists
```

- **Branch/effect split:** Every branch lives in `core/`; every dependency lives
  in `shell/`. The core returns effect descriptors (data) and never executes I/O
  directly; exhaustiveness checks (`assertNever` / `Match.tagsExhaustive`) turn
  unhandled variants into compile errors.
- **Shared transitions:** In collaborative or client-server apps, replay the
  same pure reducer on accepted operations so clients stay in deterministic
  lockstep with the authoritative coordinator.
- **Testing:** Run state-transition and property suites directly against `core/`
  in milliseconds with zero servers, layers, or mocks; cover `shell/` with a
  thin integration harness.

## 4. Deterministic-Port Systems Core (TigerBeetle / Jujutsu / Tailscale)

```text
src/
  core/              # Deterministic state machine + algebraic values (no OS I/O)
  ports/             # Narrow clock, storage, and network traits or comptime params
  sim/               # Single-seed deterministic fault harness + live checkers
  cmd/               # Real OS wiring (composition root only)
```

- **Zero ambient I/O in core:** Core never reads wall clocks, system RNG,
  filesystems, or sockets directly. Production and simulation wire the exact
  same core against real or deterministic ports.
- **First-class domain values:** Model conflicts and partial states as algebraic
  values rather than modal flags on disk or in memory.
- **Three-lane failures:** Assert programmer invariants loudly (keep assertions
  active in release where performance permits), route environmental faults to
  clean leaf exits or debounced health warnings, and return expected client
  rejections as typed values.
- **Testing:** Drive hostile faults (corruption, drops, reorder, clock skew)
  from one printable PRNG seed with adversarial fakes that enforce real backend
  constraints. Prefer in-app port injection when you own the core; when using
  below-the-runtime OS interception to make an unmodified process deterministic,
  verify which clock and I/O calls the host harness actually controls before
  claiming bit-for-bit replay.

## Reality check before adopting

Every shape trades simplicity for a guarantee. Before copying a shape from an
exemplar repository, check:

1. **Constraint fit:** Drop machinery that solves a constraint you do not have
   (for example, Worker byte caps on a local CLI, or static-only allocation on a
   variable-payload web app).
2. **Quarantine risk:** Clean leaves do not stop the outer app shell from
   growing god-files (`interactive-mode.ts`, `server.py`). Enforce boundary and
   size checks on the shell early, not just the core.
3. **Hermetic driving port:** Stateful apps and daemons should accept isolated
   data and socket paths (`--data-dir`, `--socket`) and emit a machine-readable
   readiness signal carrying the instance's actual endpoint. Confirm two
   instances run concurrently without touching each other or the live user
   instance.
4. **Mechanical gates:** Any boundary rule that matters belongs in lint, package
   exports, or CI (`mechanical-enforcement`), not only in prose.
