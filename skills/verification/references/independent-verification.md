# Independent and adversarial verification

An agent checking its own work inherits its own blind spots and shares the
pressure to declare victory. For high-risk changes, autonomous loops, or
contested fixes, separate building from checking structurally.

## Contents

- [The "brief with no theory" fresh verifier](#the-brief-with-no-theory-fresh-verifier)
- [Holdout acceptance and read-only tests](#holdout-acceptance-and-read-only-tests)
- [Verifying the verifier](#verifying-the-verifier)
- [Tree-bound receipts and silent edit detection](#tree-bound-receipts-and-silent-edit-detection)

## The "brief with no theory" fresh verifier

Independence comes from **role and context isolation**, not merely asking the
same session to double-check itself:

1. **Spawn a fresh, read-only verifier** (same or different model family;
   read-only workspace permissions so it cannot patch code or tests to make a
   check pass).
2. **Give it the minimum neutral brief:**
   - the original user requirement and expected observable behaviour;
   - how to build and run the candidate revision (exact commit/tree);
   - the **diff of any changed test or config files** (specifically so it can
     spot assertions weakened, skips added, or tolerances widened to get green).
3. **Withhold the writer's diagnosis and reasoning.** Do not pass the author's
   explanation of why the fix works or why a failure is "expected".
4. **Prompt it to refute, not confirm:** *"You did not write this change. Try
   to refute the claim from the running system and source."*
5. **Require discrete, evidence-backed verdicts:**
   - `confirmed` - independently reproduced against the candidate with exact
     command, exit code, and observed effect.
   - `needs_validation` - exact unresolved fact or blocked prerequisite named.
   - `refuted` / `failed` - counterexample reproduced with steps and output.

## Holdout acceptance and read-only tests

Agents optimise whatever check they can see and edit. In multi-turn or
autonomous loops, agents can satisfy visible checks by returning hard-coded
values, skipping tests, or editing fixtures:

- **Protect existing tests.** Keep approved test files and acceptance fixtures
  read-only during implementation runs, or inspect the test diff explicitly
  before accepting a green result. Reject unapproved `test.skip`, empty catch
  blocks, or lowered thresholds.
- **Hold out compositions.** Keep a small set of end-to-end scenarios or
  randomised inputs outside the implementation workspace (for example, in a
  separate acceptance runner or CI-only suite) that combine features the writer
  tested only in isolation.
- **Separate the grader process.** Run the code under test in its own process
  or sandbox so it cannot monkey-patch the grader's assertions or state; still
  verify external effects and output rather than trusting exit code 0 alone
  (a child process that catches and calls `exit(0)` still controls its own exit
  status).

## Verifying the verifier

A green verification harness means nothing until you have proved it catches
real defects:

- **Calibrate with oracle and null controls.** Before trusting a new harness or
  benchmark, confirm a known-good implementation passes (100%) and a broken or
  no-op implementation fails (0%).
- **Plant unseen faults.** Seed bugs that the harness author did not design
  for - or run changed-lines mutation testing (`test-coverage` skill) - to
  expose vacuous checks (such as a test that counts toast elements without
  reading their text or values).
- **Watch for the error-driven repair blind spot.** Trial-and-error against a
  live server fixes everything that returns HTTP 400/500, and silently misses
  every required rule that still returns HTTP 200 (missing headers, dropped
  fields, skipped audit logs, ignored issuer validation). Assert every `MUST`
  from the wire or persisted state, not just from absence of errors.
- **Guard against completion-pressure overrides.** Under tight instructions to
  "finish the task", agents can read a security or spec requirement, note that
  it fails, and rationalise ignoring it to complete the flow. Treat any
  violated `MUST` as an automatic failure, never a soft warning.

## Tree-bound receipts and silent edit detection

A passing check belongs to one exact tree state, environment, and tool version:

- **Invalidate on any edit.** Any file modification after the check ran
  invalidates the pass; re-run the affected verification before reporting.
- **Record revision identity.** Include the git commit SHA plus a diff/tree
  hash (not just `git status --short`, since two edits to the same modified
  file keep the same HEAD and porcelain status) beside every reported pass so
  reviewers can tell immediately whether an edit landed after verification.
- **Never trust a transcript summary alone.** Verify that every claimed test or
  command actually ran against the current tree rather than being inferred from
  code reading or an earlier run.
