# Agent-scale oracles

When human-sized spot checks miss subtle bugs, build a custom automated oracle
that exercises hundreds or thousands of cases cheaply. Use the pattern that
matches the claim.

## Contents

- [Real-corpus back-testing](#real-corpus-back-testing)
- [Record-and-replay tapes](#record-and-replay-tapes)
- [Reverse-engineered conformance suites](#reverse-engineered-conformance-suites)
- [Differential testing at scale](#differential-testing-at-scale)
- [Swarm testing (feature-omission diversity)](#swarm-testing-feature-omission-diversity)
- [Oracle-free metamorphic relations](#oracle-free-metamorphic-relations)
- [Deterministic simulation testing (DST)](#deterministic-simulation-testing-dst)

## Real-corpus back-testing

Use for parsers, schemas, mappers, or API/MCP adapters when synthetic fixtures
miss real-world quirks (odd encodings, legacy taxonomy variants, hidden markup,
or scale/precision drift):

1. **Prefer a public bulk dump over live API polling.** Use an official daily
   archive, bulk snapshot, or public schema registry instead of burning live
   API quotas. Confirm authority first when a run is local-only or requires
   credentials.
2. **Bound disk, network, and runtime upfront.** Download one bounded slice
   into `/tmp` or scratch storage. Cap archive size, record count, and
   wall-clock time, and stream or batch records instead of loading whole dumps
   into memory.
3. **Pair replay with an independent oracle.** Run hundreds or thousands of
   real records through the candidate alongside a simple secondary parser (for
   example, a stdlib parser in another language), strict schema check, or
   metamorphic invariants (determinism, hidden-text non-leakage).
4. **Bucket, shrink, and graduate.** Group mismatches by defect class, shrink
   each class into a minimal synthetic regression fixture, and commit only those
   fixtures to `testing`. Leave bulk dumps and raw payloads outside git.

## Record-and-replay tapes

Use when porting, rewriting, or verifying stateful, frame-stepped, or
interactive systems without modifying the original:

- **Intercept nondeterminism from outside.** Inject a fake clock (`Date.now`,
  `performance.now`, timers, `requestAnimationFrame`) and a seeded RNG wrapper
  that records every random draw onto a `tape`. Store each case as `{tape,
  inputs, trace}`.
- **Split cosmetic randomness.** When visual flair (particles, clouds, UI
  shimmer) shares the RNG with core logic, split callers by stack trace into a
  separate cosmetic stream and verify with an alternate seed that gameplay or
  business traces remain unchanged.
- **Wrap the output boundary when internal state is private.** When you cannot
  inspect private variables, record boundary calls (2D canvas draw-call lists,
  audio triggers, SQL statements, wire frames) per step and deep-compare them.
- **Check exact tape consumption.** Compare both the output trace and the exact
  number of random draws consumed; an extra or missing draw flags silent
  control-flow drift immediately.

## Reverse-engineered conformance suites

Use when implementing a standard, protocol, parser, or format where multiple
established implementations already exist:

1. Build an automated test suite and run it against three or more mature peer
   implementations (for example, Go, Node.js, Python, and Rust parsers).
2. Keep every case where the peer implementations agree as an independent
   conformance specification - not invented by the agent writing the code.
3. Implement your version against that suite. Pin and document any deliberate
   deviation from the peer consensus with a stated reason.

## Differential testing at scale

When you have a reference implementation (old version, naive exact model,
original binary, or peer library):

- **N+1 voting oracles:** comparing your implementation against a single
  reference cannot tell an implementation bug from a reference bug. Where a
  second reference exists, vote across them: `candidate != {refA, refB}` flags
  a strong candidate-bug hypothesis (check the spec before concluding, since
  two references can share a convention or bug); `refA != refB` flags an oracle
  discrepancy or spec ambiguity.
- **Lockstep compare with `--resync`:** stopping on the first mismatch hides
  every downstream defect. Add a diagnostic-only `--resync` mode that logs each
  mismatch, copies the reference state back into the candidate, and continues -
  surfacing downstream divergences in one run (deduplicate repeated reports of
  the same root defect). Never enable resync in the shipping gate.
- **Delta-debugging (`ddmin`) to shrink traces:** a 1,000-step failing sequence
  is unreadable. Automate binary-search shrinking over the input sequence to
  produce a 1-minimal failing input (often 3-5 steps, where no single deletion
  still reproduces the divergence), then commit that minimal reproducer.

## Swarm testing (feature-omission diversity)

Uniform-random action selection often hides bugs because actions cancel each
other out (for example, a queue tested with 50% push and 50% pop spends most of
its budget near shallow depths and reaches capacity or wraparound far less
often than push-heavy mixes):

- Instead of running one "all actions enabled" fuzzer, generate a swarm of
  configurations, each randomly **omitting a subset of actions or features**
  (and varying duty cycles), seeded for replayability.
- Record which configurations triggered each failure; comparing active action
  sets across failing runs immediately narrows down which feature caused it.
- For stateful web and terminal UIs,
  [Bombadil](https://antithesishq.github.io/bombadil/) pairs `--swarm` action
  omission with LTL invariants and trace shrinking; see the `testing` skill's
  `references/property-based-testing.md` for spec patterns and traps.

## Oracle-free metamorphic relations

When no reference implementation exists, assert how the output must relate
across transformed inputs:

- **Step composition:** `advance(N)` equals `advance(k); advance(N - k)` for
  any `k` (catches hidden buffer resets or per-call rounding).
- **Chunk invariance:** processing data in 1-unit chunks vs one N-unit chunk
  produces bit-identical output (catches streaming/audio/parser boundary bugs).
- **Save/reload round-trip:** `serialise -> deserialise -> step(1)` equals
  `step(1)` (catches fields omitted from snapshots or persistence).
- **No-op padding:** inserting idle ticks or no-op events shifts downstream
  timestamps predictably and alters nothing else.
- **Specialisation, monotonicity, symmetry, and scaling (Polya):** check
  boundary degeneracies (e.g. `max = 1`, `discount = 0`), monotonic growth,
  argument symmetry, and dimensional scaling.
- **Document explicit non-relations.** Write down transformations that look
  symmetric but are *not* valid for this system (for example, asymmetric
  rounding or intentional platform differences) so future agents do not waste
  time chasing false bugs.

## Deterministic simulation testing (DST)

For distributed state, retries, replication, queues, or crash recovery where
real concurrency is flaky and slow to reproduce:

- Drive clocks, networking (drops, delays, reorders, partitions), storage
  faults, and process crashes from a single-threaded seeded scheduler.
- A failing run becomes a single seed you can replay bit-for-bit, inspect at
  any step, and rerun after fixing the bug.
- Combine DST with fault injection or mutation of the system under test to
  confirm the simulation properties actually catch real failures (see
  `references/independent-verification.md`).
