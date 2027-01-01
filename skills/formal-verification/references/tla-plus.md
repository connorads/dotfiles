# TLA+

Facts checked 2026-09-23 against the TLC source and release notes; re-check
flags with `java -cp tla2tools.jar tlc2.TLC -help`.

## Contents

- [Setup](#setup)
- [Running TLC](#running-tlc)
- [Everystate (fast Rust checker and trace conformance)](#everystate-fast-rust-checker-and-trace-conformance)
- [Spock (typed TLA, inductive proofs and trace conformance)](#spock-typed-tla-inductive-proofs-and-trace-conformance)
- [Modelling rules](#modelling-rules)
- [Sanity-check a spec](#sanity-check-a-spec)
- [Liveness](#liveness)
- [Tying the spec to code](#tying-the-spec-to-code)
- [LLM failure modes](#llm-failure-modes)

## Setup

- Needs Java 11+. Without one, unpack a pinned JDK archive into the working
  directory rather than installing system-wide.
- `tla2tools.jar` from <https://github.com/tlaplus/tlaplus/releases>. `v1.8.0`
  shipped as a stable release on 2026-12-31. Record the release tag and its
  checksum.
- VS Code extension `tlaplus.vscode-ide` replaces the unmaintained Toolbox and
  exposes SANY and TLC as language-model tools.

## Running TLC

```sh
java -cp tla2tools.jar tla2sany.SANY Spec.tla          # parse and level-check first
java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC \
  -config Spec.cfg -workers auto -coverage 1 Spec.tla
```

- `-deadlock` **disables** deadlock checking (same as `CHECK_DEADLOCK FALSE`,
  and overrides the `.cfg`). Deadlock checking is on by default. A bounded
  clock (`now < MaxTime`) deadlocks at the bound; handle that in the spec
  (let `Tick` stutter or add a terminal `Done` step) rather than switching
  the check off.
- `-workers` defaults to 1. `-coverage 1` prints per-action coverage every
  minute and at the end; read it.
- SANY exits 0 on a *semantic* error (verified: `Unknown operator` still
  exits 0; a syntax error exits 255). Check its output for errors, not just
  the exit code.
- TLC exit codes: 0 pass, 11 deadlock, 12 invariant violated, 13 liveness
  violated, 150 spec parse error, 151 `.cfg` parse error. Branch on them, not
  on grepping output.
- `pcal.trans Spec.tla` translates PlusCal in place and **overwrites
  `Spec.cfg`** unless given `-nocfg`.
- `.cfg` keywords: `SPECIFICATION`, `INIT`/`NEXT`, `CONSTANTS`, `INVARIANT(S)`,
  `PROPERTY`/`PROPERTIES`, `CONSTRAINT`, `SYMMETRY`, `VIEW`, `CHECK_DEADLOCK`.
  Every `CONSTANT` in the spec needs a value; mismatches are a common LLM
  error.

## Everystate (fast Rust checker and trace conformance)

Verified 2026-11-29 against `everystate` `v0.4.1` (<https://github.com/mattzcarey/everystate/releases/tag/v0.4.1>).

```sh
everystate -config Spec.cfg -json Spec.tla
everystate conform -trace run.jsonl Spec.tla
```

- **When to use it:** use `everystate` for the fast edit-check loop and JSONL
  trace conformance against existing `.tla` and `.cfg` files (millisecond
  startup, native executable, machine-readable `-json` verdicts and
  counterexamples). Cross-check consequential models with Java SANY and TLC
  before acting on a pass.
- **Setup:** download a pinned release archive into the project or a scratch
  directory and verify its published SHA-256 digest before running it.
- **Exit codes:** `0` pass, `12` invariant violated, `20` trace conformance
  mismatch (a recorded observation violates the spec's transitions).
- **Trace conformance rules:**
  1. Define the explicit mapping from implementation events to spec variables
     and actions before capturing a trace.
  2. Start with zero hidden/unobserved steps allowed; widen only with a
     documented reason.
  3. Qualify the checker with both one compliant trace (exits `0`) and one
     deliberately non-conforming trace (exits `20` or `12`).
  4. Remember scope: a conforming trace proves the model admits the recorded
     observations. Unobserved code paths and unexecuted interleavings remain
     open.
- **Known limits (`v0.4.1`):** upstream's conformance suite reports 383/414
  matches against TLC with 26 listed differences (including missing SANY
  semantic checks, unsupported Java overrides, and temporal checking
  differences) and 4 skips. State is kept in memory only, and TLAPS proof
  blocks are parsed without being checked. Always run Java SANY + TLC on models
  whose results drive design or code changes.

## Spock (typed TLA, inductive proofs and trace conformance)

Verified 2026-12-11 against `spock` `0.13.0` (`spock --version`). Run
`spock skill` for its bundled language syntax and workflow guide rather than
guessing `.spock` grammar.

```sh
spock check --json Spec.spock                 # explicit-state BFS (0.22+ applies COI/POR by default; pass `--exact` for unreduced counts; `--gpu` for Metal/CUDA; `--symbolic --depth N` for SMT)
spock prove --json Spec.spock                 # unbounded induction via EPR + Z3/cvc5 (--triage-depth 6 default)
spock trace --require-all-actions --require-all-fields Spec.spock run.jsonl
```

- **When to use it:** prefer Spock for new typed state-machine specs that need
  fast native/GPU checking, unbounded inductive proofs (`spock prove`), and
  NDJSON runtime trace checks from one file without a JVM. Use Java SANY + TLC
  when interoperating with existing `.tla` / `.cfg` specs.
- **Exit codes:**
  - `spock check` (0.14+): grades against `expect` (`0` all expectations met,
    `1` unexpected outcome; on 0.13 and earlier: `0` pass, `10` false
    assumption, `11` deadlock, `12` invariant, `13` property, `150` error).
  - `spock prove`: grades against `expect` on 0.14+ (`0` met, `1` unexpected;
    on 0.13: `0` proved, `10` false or contradictory assumptions, `12`
    inductive/invariant failure, `13` step-property failure, `15` unknown or
    timeout, `150` error).
  - `spock trace`: `0` match, `12`/`13` match with invariant/property failure,
    `14` no match, `16` match missed a coverage gate, `150` error.
- **Guardrails:** never pass `--no-vacuity` to `spock prove` silently (it skips
  checking that `assumptions` are satisfiable). On `spock trace`, pass
  `--require-all-actions` and `--require-all-fields` (and `--max-stutters` when
  stuttering would mask missing events), and confirm a deliberately corrupted
  trace exits `14`, `12`, or `13`. When using `--symbolic`, report `--depth` as
  a bounded check, not an unbounded proof.

## Modelling rules

- One action per real atomic step: a SQL statement, an RPC, a syscall, a
  lock acquire. Merging steps hides races; MongoDB's trace checking failed on
  a spec that made a two-step election atomic.
- A process may read only what it could actually observe. Reading another
  process's local state models a system that doesn't exist.
- Model the environment's failures explicitly: crashes, pauses, message loss,
  clock skew, replica loss. A spec without them checks the happy path.
- External side effects (a charge, an email) get their own variable, so the
  property is about what the outside world saw, not about table rows.
- Small constants first (2 processes, 1-2 values), grow until state counts
  stop surprising you. Record the final bounds and distinct-state count.

## Sanity-check a spec

1. SANY parses; TLC runs with deadlock checking on.
2. Coverage: every action produced distinct states. A zero means a guard is
   never enabled.
3. Canary invariants that must fail: `~(goal reached)`, e.g.
   `NotCharged == charges = 0`. Each needs a counterexample of plausible
   length. If one passes, the spec cannot reach the states you care about.
4. Mutation: break the algorithm (drop the fence, reorder two steps) and
   confirm the real invariant now fails.
5. `TypeOK` catches malformed state; it is not a correctness property.
6. Report bounded results as bounded: "no violation with 2 workers, 1 job,
   depth 13, 195 distinct states", never "proved". Unbounded safety needs an
   inductive invariant (Apalache: check `Init => Inv`, `Inv /\ Next => Inv'`,
   `Inv => Safety`) or TLAPS.

## Liveness

- Safety says nothing bad happens; a spec that does nothing satisfies it.
  Check at least one progress property (`<>`, `~>`) as a `PROPERTY`.
- Liveness needs fairness: `WF_vars(A)` / `SF_vars(A)` in the spec formula,
  or `fair process` / `-wf` / `-termination` in PlusCal. With no fairness,
  liveness fails on stuttering; with too much, it passes on behaviours the
  system can't guarantee. Write down why each fairness condition is
  physically true.
- Vacuous implications: for `P ~> Q`, check that `P` actually occurs, and
  negate `Q` to confirm TLC reports a lasso.
- `CONSTRAINT`, `SYMMETRY` and `VIEW` can make liveness checking unsound
  (Specifying Systems §14.3). Check liveness in a model without them.

## Tying the spec to code

A model checks a design. To claim anything about code:

- **Trace validation:** log observable events from the implementation and
  check each trace is a behaviour of the spec (Azure CCF in CI found 6 bugs;
  run TLC depth-first for traces, or run `everystate conform -trace run.jsonl
  Spec.tla` for fast local JSONL conformance checks).
- **Model-based test generation**: one test per spec behaviour (MongoDB got
  100% branch coverage).
- Otherwise report the result as design-only.

## LLM failure modes

Observed in benchmarks and practice (SysMoBench, Wayne 2026):

- Unicode operators (`∧ ∈`) instead of ASCII (`/\ \in`); missing `====`;
  markdown fences left in the file.
- `.cfg` out of sync with the spec's constants.
- Invariants that are tautologies or only restate `TypeOK`; liveness missing
  even when asked.
- Copying a textbook spec's shape (classic Paxos or Raft) instead of the
  system's actual steps.
- Proposing fixes that aren't physically realisable ("make check-and-charge
  atomic" when one side is an external API).
