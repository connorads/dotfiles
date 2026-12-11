# Evals

The harness for proving a skill changes behaviour. Scale it to stakes: a
personal skill might get two prompts and human review; a published skill that
fires daily deserves the full loop. Exploratory mode (human-reviewed) is
legitimate when the user wants to iterate live or the output is subjective,
but then captured outputs plus user feedback *are* the eval.

agentskills.io/skill-creation/ documents an official eval methodology
(`evals/evals.json`, trigger-rate testing, a skill-creator plugin) that
mirrors this loop; this skill's own `evals.json` uses the upstream fields
(`prompt`, `expected_output`, `files`, `assertions`) plus optional
deterministic `checks`, which clients that don't know them ignore.

## Contents

- [Test prompts](#test-prompts)
- [Running: with-skill vs baseline](#running-with-skill-vs-baseline)
- [Grading](#grading)
- [Micro-testing wording](#micro-testing-wording)
- [Trigger testing](#trigger-testing)
- [When the loop ends](#when-the-loop-ends)

## Test prompts

Write 2-3 prompts a real user would type. Realism is what counts -
sanitised prompts pass trivially and hide the failures that matter:

- **Messy and specific**: file paths, column names, a bit of backstory,
  lowercase, abbreviations, a typo. "ok my boss sent me this xlsx (downloads,
  'Q4 final FINAL v2.xlsx'), need profit margin as a % - revenue col C, costs
  col D i think" beats "Format this spreadsheet".
- **Substantive**: agents handle trivial one-step tasks without consulting
  skills, so a too-simple prompt tests nothing.
- **Varied**: different phrasings of the intent; at least one edge case; one
  case where this skill competes with a neighbour and should win.
- **Should-not-perform**: for skills with escape hatches or scope fences,
  include prompts where success is *skipping* the skill's main procedure and
  just doing the task. Over-steering (running the procedure on an exempt
  request, or withholding the asked-for deliverable) is a failure only these
  prompts catch.

Every prompt is a permanent asset. Keep them with the skill (e.g. an `evals/`
dir, noted in SKILL.md so it doesn't read as an orphan). Real-world failure
reports become test cases before the fix. For trigger-description work, keep a
small validation set held out from wording edits so the description doesn't
overfit the first failures you saw.

## Running: with-skill vs baseline

For each prompt, run fresh sessions in parallel:

- **With-skill** - the draft under test.
- **Baseline** - no skill (when creating), or the current/previous version
  (when editing; snapshot it before you start).
- **Ad-hoc arm** (deliberately-invoked skills) - the task plus the one-line
  instruction a user could type unaided ("do a bit of product discovery on
  this first"). A steering skill must beat this arm, not just the bare
  baseline: the delta over the sentence is what the skill actually earns.

Fresh sessions are non-negotiable: the authoring conversation knows the
skill's intent and masks exactly the ambiguities you're hunting.

Fresh also means uncontaminated: user/project memory files
(CLAUDE.md/AGENTS.md) and the user's own skills often overlap a skill's domain
and silently inflate or mask the baseline.

**Default: `scripts/run_evals.py` (EXECUTE).** It runs every case with and
without the skill against Claude Code, Codex, or Antigravity (`agy`), in
parallel, each in its own temp workspace outside any memory-file tree:

```sh
scripts/run_evals.py <skill-dir> --agent claude --model <m> --runs 3 --max-cost-usd 10
scripts/run_evals.py <skill-dir> --agent agy --model <m> --judge-agent claude --runs 3
```

The with-skill arm places the skill at the workspace's `.claude/skills/` and
`.agents/skills/`, so the agent discovers it like any project skill and
chooses whether to load it; each run records whether it did. It grades
`checks` deterministically and `assertions` with a blind judge (redacting tool
calls that load the skill under test, with optional cross-model judging via
`--judge-agent`), and writes `results.json` (the upstream `benchmark.json`
shape) plus `report.md` linking every transcript - read those, per Grading
below. `--help` lists the flags. Exit 1 covers failed, errored or ungraded
with-skill runs and invalid usage. Exit 2 means the cost ceiling stopped the
suite early.

Cases without `checks` or `assertions` still collect outputs for human review.
A narrative `expected_output` does not create an automatic grader. These runs
appear as `UNGRADED`, with `pass_rate: null` in `grading.json`. Each arm reports
an `ungraded` count and excludes these runs from its pass-rate statistics.
An arm with no scored runs has `pass_rate: null`. Ungraded runs prevent
automatic suite success; inspect their transcripts and outputs manually.

**Fallback, by hand** (another client, or no Python): run each prompt in a
fresh headless session from a temp dir holding a copy of the case's `files`.
Claude Code: `claude -p --setting-sources project` with the skill copied into
the temp dir's `.claude/skills/` (`--setting-sources ""` also drops project
skills, so the with-skill arm would never see it). Codex: `codex exec
--ignore-user-config` still reads `~/.agents/skills` and `~/.codex/AGENTS.md`,
so point `HOME` and `CODEX_HOME` at a temp dir holding only `auth.json`.
Antigravity (`agy`): point `HOME` at a temp dir with an empty `.gemini/config/`,
no `.agents/`, and symlinks to `$HOME/.gemini/antigravity-cli` (and
`$HOME/Library` on macOS for Keychain auth), then run `agy --output-format
stream-json --dangerously-skip-permissions --print="<prompt>" < /dev/null`
inside the temp workspace with the skill at `.agents/skills/`. Where
the environment offers subagents instead, spawn all runs in the same turn;
their shared memory files are the contamination to watch.

Capture per run: the outputs the user cares about, the full transcript, token
cost, and wall time. Token cost is a grading dimension because skill text
competes with the conversation for context. Wall time is informational because
machines and network conditions vary.

## Grading

Grade the transcript, not just the output. The questions that find revisions:

- Did the agent read the skill's references when relevant - or answer from
  the body alone? (A never-read reference may be mis-routed, or dead weight.)
- Did any section change nothing? Candidate for deletion.
- Did runs independently reinvent the same helper or multi-step dance? That's
  the signal to bundle a script.
- Can deterministic trace assertions check the process? Prefer concrete events
  where available: skill invoked, references read, commands run, files created,
  and command order.
- Did it follow the *description* instead of the body? The signature: the
  procedure's *content* appears but its control flow doesn't - ordering
  drifts, stop points and escape hatches vanish. Verify the transcript shows
  an actual body read. (See [description.md](description.md) - even a
  trigger-only description can steer most of the content; the behaviours
  need the body.)
- Where did it rationalise around a rule? Copy the excuse verbatim into a
  rationalisation table (see
  [instruction-forms.md](instruction-forms.md)).
- Do the skill's own examples run? Commands, flags, and names a skill asserts
  are domain claims - verify a sample against the live tool. Reviewing the
  prose while trusting the claims misses exactly the bugs users hit first.

For objectively checkable outcomes, write assertions and script the check -
scripts are rerunnable across iterations and don't grade generously.
Subjective qualities (style, taste) get human review, not forced assertions.
When comparing two versions rigorously, grade blind: give a judge both
outputs unlabelled.

## Micro-testing wording

When one instruction keeps misfiring, isolate it: run the smallest task that
exercises it, 5+ fresh samples per wording variant, and read every output.

- **Convergence** across samples → the wording is tight.
- **Variance** → the instruction is ambiguous; tighten and re-sample.

Read the outputs yourself. Programmatic pass/fail on small samples overstates
success, and the *way* a variant fails tells you the next wording.

## Trigger testing

Descriptions get their own eval: ~15-20 realistic queries, mixed
should-trigger and should-not-trigger, run fresh, scored on whether the skill
loaded.

The valuable negatives are **near-misses** - queries sharing vocabulary with
the skill but needing something else. "Write a fibonacci function" as a
negative for a PDF skill tests nothing; "pull the tables out of this scanned
contract" (needs OCR, not your PDF-forms skill) tests the boundary. Run each
query more than once - triggering is stochastic, and a 2/3 trigger rate is a
different problem (ambiguous description) than 0/3 (wrong description).

Split trigger prompts into training and validation sets when tuning a
description. Use the training set to revise wording, then pick the final
wording by validation pass rate. Before shipping a description change, run at
least one held-out should-trigger prompt and one near-miss should-not-trigger
prompt.

Trigger pass rates do not transfer across model families. A description that
triggers 3/3 on Claude or Codex can silently score 0/3 on Gemini or Antigravity,
especially when competing autoload skills or long harness prompts dilute the
skill list. When a skill targets multiple harnesses, run the trigger suite
against each target family (`--agent claude`, `--agent codex`, `--agent agy`)
and grade cross-model (`--judge-agent`) before calling a description settled.

## When the loop ends

Stop when the user says done, feedback comes back empty, or an iteration
moves nothing. Convergence across re-runs is the ship signal; variance means
tighten wording, not add more prose. Diminishing returns on the same stubborn
failure means change *form*, not intensity - see
[instruction-forms.md](instruction-forms.md).
