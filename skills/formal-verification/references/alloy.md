# Alloy 6

Behaviour verified 2026-12-11 against `alloy6` `6.2.0` (`alloy6 version`). Run
`alloy6 exec` with no arguments to inspect available flags (`--help` is rejected
as an unknown option).

## Running headlessly

```sh
alloy6 exec -o - -t text model.also          # run commands and print solutions to stdout
alloy6 exec -c my_check -o - -t json model.also
alloy6 exec -f -o /tmp/alloy-out model.also  # writes solutions + receipt.json
```

- **`alloy6 exec` exits `0` even when a `check` finds a counterexample (`SAT`).**
  Never treat exit `0` as a pass. Read the `SAT` / `UNSAT` summary lines or
  `receipt.json`: for `check`, `UNSAT` means no counterexample in scope and
  `SAT` means the assertion failed; for `run`, `SAT` means an instance exists
  and `UNSAT` means the predicate is unsatisfiable in scope.
- Without `-o -`, `alloy6 exec` creates a `<stem>/` directory next to the `.also`
  file containing solutions and `receipt.json`; pass `-f` to overwrite it or
  `-o -` to avoid leaving generated directories in a repo.
- Pass `-n` (`--nooverflow`) when integer arithmetic matters; Alloy's default
  `Int` bitwidth is 4 bits (`-8..7`), so sums wrap silently unless guarded or
  widened (`for 5 Int`).

## Vacuity and scope rules

- **Contradictory `fact`s make every `check` pass vacuously.** If a `fact`
  block has no satisfying model, even `check { no A and some A }` returns
  `UNSAT`. Pair every model with a `run sanity {}` (plus targeted reachability
  `run` canaries) and confirm each returns `SAT` before trusting any `check`.
- **Report the exact bounds.** Alloy searches finite scopes only (`for N`, and
  bounded trace length via `steps` for Alloy 6 `var` / temporal formulas). State
  the signature scopes, `Int` bitwidth and step bound in the report rather than
  claiming an unbounded proof.
- **Seed a bug and watch `check` flip to `SAT`.** Drop one guard or `fact`,
  confirm a concrete counterexample appears, then restore it.
