# Audit: escape hatches and the trusted base

Each hatch below lets a check pass without proving the statement. Grep the
diff for them, run the tool's audit, and report every survivor as an
assumption. Tool behaviour verified where marked (✓): Lean `v4.36.0`, Spock
`0.13.0`, and Alloy `6.2.0` on 2026-12-11; Bend `2.0.25` on 2026-09-23.
Re-verify after a toolchain upgrade.

## Escape hatches by tool

| Tool | Hatch | Effect | Detect |
|---|---|---|---|
| Lean 4 | `sorry`, `admit` | Unproved; `lake build` still exits 0 (✓ v4.36.0) | `lake build --wfail`; `#print axioms` shows `sorryAx` |
| Lean 4 | `axiom` declaration | Any statement, no warning at all (✓ v4.36.0) | `#print axioms` lists it |
| Lean 4 | `native_decide`, `implemented_by`, `extern` | Trusts the compiler or a replacement; proofs of `False` have been found this way | `#print axioms` shows a `_native` axiom (✓ v4.36.0) |
| Lean 4 | `partial def` | Function becomes opaque; nothing about it is provable (✓) | Grep; use `termination_by` instead |
| Dafny | `assume`, `assume {:axiom}`, `{:verify false}`, `{:extern}`, bodiless lemmas | Unproved facts or skipped members | `dafny audit` |
| Verus | `assume`, `admit`, `assume_specification`, `#[verifier::external_body]`, `#[verifier::external]` | Unproved facts or trusted bodies | Run Verus with `--no-cheating` (verified on Verus 0.2026.12.27, 2027-01-01, rejecting `assume`, `admit`, `assume_specification`, and `external_body`); where trusted bodies remain, grep against a reviewed allow-list and report every survivor |
| Kani / CBMC | Over-constraining `kani::assume`, small unwind bounds, stubs | Assertions become unreachable; vacuous pass | `kani::cover!` on the interesting paths; unwinding assertions stay on |
| TLA+ | `-deadlock`, `CHECK_DEADLOCK FALSE`, `CONSTRAINT`, `SYMMETRY`/`VIEW` with liveness, missing fairness | Checks skipped or liveness results unsound | Read the command line and `.cfg`; canaries; see [tla-plus.md](tla-plus.md) |
| Spock | `--no-vacuity` on `spock prove`, `--symbolic --depth N`, omitted trace coverage gates, `expect` changed to match failure | Skips assumption satisfiability, bounds check, or hides uncovered trace paths (✓ 0.13.0) | Reject `--no-vacuity`; require `--require-all-actions` / `--require-all-fields` on traces; diff `expect`; see [tla-plus.md](tla-plus.md) |
| Alloy 6 | Contradictory `fact`s, ignoring `SAT` when `alloy6 exec` exits `0`, small `for N` or default 4-bit `Int` overflow | Every `check` returns `UNSAT` vacuously, or failed `check` (`SAT`) looks green on exit code (✓ 6.2.0) | Pair every `check` with a `run {}` canary returning `SAT`; read `SAT`/`UNSAT` or `receipt.json`; pass `-n`; see [alloy.md](alloy.md) |
| Bend 2 | `@unsafe def`, foreign `import "..."`, laws proven outside `LAWS.bend` | Proves anything; in an imported file, passes with no warning (✓ 2.0.25) | Grep; see [bend.md](bend.md) |
| Any | `ensures true`, weakened `requires`, strengthened hypotheses, edited statement | Proves a different, weaker claim | Diff the statement against the approved version. In Verus, pair the passing proof with a `#[cfg(refute = "case")]`-gated refuted twin asserting a deliberately false result on the same input and require Verus to reject that specific assertion with a verification error (not a compile error, missing feature, or timeout) |
| Any | Contradictory hypotheses | Every conclusion follows | Check hypotheses are satisfiable (instantiate them with a concrete example) |

## The trusted base

"Verified" always means "verified, assuming": the checker's kernel, the
logic's axioms, the SMT solver, the compiler and any unverified shim, FFI or
I/O layer. Bugs in verified systems cluster there (CompCert's front end, the
shims of IronFleet and Verdi). Report which of these the result leans on.
The stronger options, when stakes justify them:

- Lean: `leanchecker --fresh` (bundled with every Lean toolchain since v4.28.0,
  replacing the archived `lean4checker`) replays the build through the kernel;
  `lake comparator` checks a proof against a human-written challenge statement
  in a sandbox (pass `--paranoid` for independent kernels;
  [Validating Proofs](https://lean-lang.org/doc/reference/latest/ValidatingProofs/)).
- Model checkers: trace validation or model-based test generation ties the
  spec to the running code; without it, say *design only*.
- Any verified model of production code: differential testing between model
  and code.
- Rust implementation proofs (Kani / Verus): verify which harnesses actually
  ran in blocking CI, and confirm conditional compilation delivers the same
  executable logic to the verifier and the shipping build.
