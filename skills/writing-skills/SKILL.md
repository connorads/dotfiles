---
name: writing-skills
description: >-
  Guides creating, editing, reviewing, and debugging Agent Skills and SKILL.md
  directories. Use when writing a new skill, improving or reviewing an existing
  skill, fixing a skill description or frontmatter, structuring references,
  scripts, assets or evals, packaging a skill, or diagnosing a skill that does
  not trigger or does not change agent behaviour. Covers portable Agent Skills
  spec, progressive disclosure, eval design, and client compatibility notes.
  Not for using an existing skill to perform its domain task.
---

# Writing Skills

A skill is a debugging tool for agent behaviour, not documentation. Everything
here reduces to one question:

> **What does the agent get wrong without this skill - and how will I know
> it's fixed?**

A skill earns every token only by changing what the agent does. A sentence
that doesn't change behaviour costs context in every future session and earns
nothing. When any decision below feels unclear, return to the question.

## Is a skill the right tool?

Three mechanisms overlap; pick by trigger, not habit:

- **Skill** - procedural knowledge loaded when the *agent decides* the task
  matches. Triggering is a heuristic: it both over- and under-fires.
- **Command / explicit prompt** - a deterministic, *user-invoked* step (some
  clients implement commands as skills with invocation controls, so the line
  blurs; the deciding question is deterministic user invocation vs trigger
  heuristic, not which primitive). If something must happen every time, a
  skill's trigger heuristic is the wrong enforcement mechanism.
- **Tool / MCP** - external capability or connectivity, not knowledge.

The cheapest fix is often not writing a skill at all.

## The loop

1. **Watch it fail** - run the task without the skill, capture failures verbatim
2. **Draft the minimum** that addresses those failures
3. **Test** - eval mode or exploratory mode
4. **Read the transcripts**, not just the outputs
5. **Revise** - feed gaps back; prune as deliberately as you add
6. **Re-test**; stop on convergence

One rule holds the loop together: **no instruction without an observation that
it changes something**. Usually that observation is a failing run - which stops
you documenting imagined problems, and gives every line a reason you can point
to later when deciding whether to keep it. What counts as a positive result
varies by archetype (step 1); "I predict the agent would get this wrong" is
never one of them.

### 1. Watch it fail

Run the real task in a fresh session *without* the skill (when editing an
existing skill: with the current version). Copy the failures - and the agent's
rationalisations for them - verbatim. These quotes are the strongest
justification any instruction can cite, and they become your first test cases.

While you have the failures in front of you, classify them: is the agent
producing the *wrong shape of output*, or *breaking a rule under pressure*?
The two need opposite instruction forms - read
[references/instruction-forms.md](references/instruction-forms.md) before
drafting if the answer isn't obvious.

**Stance skills read the baseline differently.** When the payload is accumulated
taste rather than a correction - an ordering of preferences, a default with an
escape hatch, borrowed judgement - the baseline rarely fails. It produces a
defensible answer that isn't the call you'd make. That **divergence** is the
observation. Where the baseline already makes your call unprompted, the content
is redundant even though nothing failed.

**Recipe skills skip the baseline.** When the payload is commands the agent runs,
there's no baseline failure to watch - it lives in your own unrun commands. Run
every fragile line live before it ships, ideally via a fresh-context agent that
shares none of your drafting assumptions. A run that hangs, times out, or
returns empty is a failure to investigate, not a pass.

### 2. Draft the minimum

Write the **description first** - it alone decides whether the body is ever
read, which makes it the most important sentence in the skill. Read
[references/description.md](references/description.md) when writing or
debugging one.

Then draft the body against the observed failures, applying these tests to
every sentence:

- **"Can I assume the model knows this?"** If yes, delete it. Gotchas,
  non-obvious edge cases, house conventions, and exact tool invocations are
  the high-signal content; general knowledge is padding. Calibrate this test to
  what the line costs when unused: an autoloaded body pays in every session of
  every tool, a `references/` file pays only once something routes to it, and a
  catalogue skill pays nothing until invoked. Strictest at the top of that
  ladder, loosest at the bottom. A deliberately-invoked skill
  (catalogue/command-style) is a steering mode - knowledge the model holds
  but demonstrably won't apply unprompted (shown by a baseline run, not
  predicted) is fair content there, and the bar shifts to "does invoking
  this beat typing an ad-hoc sentence?" It must still encode
  a specific stance - order, defaults, escape hatches - never a neutral
  summary.
- **Standing rules, not one-time steps.** The body enters the conversation
  once and persists; the agent doesn't re-read the file later. Phrase
  guidance that should apply throughout as an ongoing rule, not an action to
  perform now.
- **Timeless present, keep versions that set a threshold.** A *threshold* stays true
  whenever it's read (`3.12+`, `since Kafka 2.4`) - not rot, keep it. A
  *snapshot* ages silently (`current 4.3`, prices, `recent changes`); deleting
  its date only hides the staleness so it reads as eternal truth - repoint to a
  live source (`--help`, official docs) or keep an honest as-of caveat
  (`verified 2026-06-30 against X`). The checker enforces phrasing only,
  because staleness is a fact about the world, not the text. So every revision
  of a skill includes a freshness sweep: re-verify its as-of caveats and
  executable claims (counts, versions, flags, API fields) against the live
  source, and update or repoint whatever drifted. The as-of markers and
  version literals the checker tolerates are the sweep's target list.
- **One source of truth.** Any rule, table, or protocol lives in exactly one
  file; every other mention is a one-line pointer. Duplication drifts as the
  skill evolves and inflates a rule's apparent importance.
- **One default with an escape hatch**, not a menu of equal options - menus
  make the agent waste steps choosing. Use one consistent term for each
  concept throughout.

Anchor the skill on a single mental model or question stated up front (as this
file does). A checklist covers the cases you listed; a guiding question lets the
agent resolve cases you didn't.

Structure follows the three loading levels - metadata (always in context),
SKILL.md body (loaded on trigger), bundled files (loaded on demand):

- Keep the body lean; push depth into `references/` behind a routing line or
  table that says *when* to read each file ("when the task involves X, read
  Y") - a generic "see references/" never fires.
- Bundle a script in `scripts/` when you observe the agent reinventing the
  same deterministic logic across runs; mark whether it's to EXECUTE or to
  read as reference. Give scripts clear CLI arguments, check dependencies,
  prefer structured output when another step consumes it, and make errors
  actionable enough for the agent to recover. Two hard requirements: no
  interactive prompts (a script that waits on stdin hangs the agent), and
  bounded output (harnesses truncate, so a chatty script loses its own signal).
- Match specificity to fragility: prose and principles for judgement calls;
  exact commands ("run exactly this, no extra flags") for fragile,
  destructive, or consistency-critical operations. Calibrate each part of a
  mixed skill independently.

Spec rules for frontmatter, naming, and layout are in
[references/spec-and-packaging.md](references/spec-and-packaging.md) - read it
before first shipping rather than mid-draft.

### 3. Test

Three lanes, same shape, different rigour:

- **Eval mode** - write realistic prompts (messy, specific, the kind a real
  user types - clean sanitised prompts hide triggering failures). Run each
  with-skill and baseline (no skill, or the old version) in **fresh sessions**,
  in parallel where the environment allows. Keep a held-out validation slice
  for description changes so trigger wording doesn't overfit the first misses.
  Run the arms with `scripts/run_evals.py <skill-dir> --agent claude|codex`
  (EXECUTE); read [references/evals.md](references/evals.md) for the full
  harness and the by-hand fallback.
- **Exploratory mode (human-reviewed)** - iterate live with the user on real
  tasks when the output is subjective or the user prefers a conversational
  loop, or when the skill mutates external accounts (signups, OAuth consoles,
  billing portals) where fanning out `--runs 3` in parallel is unsafe. Put
  deterministic helpers under `tests/` and run one live pass (or a local fake).
  Capture the outputs and feedback; the human review is the eval.
- **Inbox mode (high-judgement skills)** - for fuzzy taste skills (voice,
  design, code review), log live corrections into an inbox without derailing
  the task, then batch-distil them into rules and lint checks.

Fresh sessions matter in both lanes: leftover authoring context masks exactly
the gaps you're testing for.

### 4. Read the transcripts, not just the outputs

A skill can produce the right final answer while wasting steps, ignoring its
bundled scripts, or following the description instead of the body. Grade *how*
the agent got there: the questions, and which to script as trace checks, are
in the Grading section of [references/evals.md](references/evals.md).

### 5. Revise

Feed each observed gap back as a targeted edit, and resist the accretion
instinct: adding feels safe and removing feels risky, so skills rot by
growth. Every revision should ask what can be deleted - no-op sentences,
duplicated rules, hedged clauses - with the same energy it asks what's
missing.

When a fix won't stick, don't escalate to shouting (all-caps, bold, MUST).
Reframe: explain the why, try a different metaphor, or restructure the task -
[references/instruction-forms.md](references/instruction-forms.md) covers
which forms work for which failures, and why hedging a working rule breaks it.

### 6. Re-test and stop

Re-run the same prompts in fresh sessions. Convergence across runs means the
wording is tight - ship. High variance means the instruction is ambiguous -
tighten and repeat. Stop when the user is happy, the feedback is empty, or
iterations stop moving the needle.

After shipping: every real-world "it didn't trigger" or "it did the wrong
thing" report becomes a permanent test case before you fix it.

The baseline improves underneath the skill as models get stronger. Periodically
re-run the eval prompts *without* it and retire or shrink whatever the model now
does unaided - a skill teaching what the agent already knows is pure context
cost.

Truth decays underneath it too: run the freshness sweep from the
timeless-present rule (step 2) on every revision.

## Ship checklist

Run `scripts/check.sh <skill-dir>` (EXECUTE) - it validates frontmatter
against the spec's closed field set and greps for the common hygiene failures:
shipped caches, orphaned files, doc-rot phrasing, long references without a
contents list. Then verify the things a script can't:

- Description states what *and* when, with the trigger words users actually
  type - and doesn't summarise the workflow.
- Autoloaded or global skills actually load in every agent harness you use
  (e.g. Claude Code, Codex, Antigravity).
- Every bundled file is reachable from SKILL.md; references are one level
  deep from the skill root.
- No machine-specific paths; bundled scripts are referenced relative to the
  skill directory. Any required binary is checked for, with a portable
  fallback.
- Bundled scripts and resources are reviewed as executable or instructive
  content: flag network access, broad filesystem access, secret handling, or
  any path that could move data outside the user's intent. When a skill touches
  credentials, keep raw secrets out of argv, stdout, and tool artifacts (such as
  browser snapshots) by piping straight into a mode-`0600` file via a script.
- The skill's executable claims - commands, flags, type names, API fields, and
  any environmental assumption the procedure rests on (what another process can
  see, whether a tool exists in that context) - are spot-checked against the
  live tool. Craft review alone ships domain
  bugs: a skill can be structurally perfect while its first example errors.
  "Couldn't verify" is only true after `command -v <tool>` fails; run that
  check before writing it.
- The skill has one coherent responsibility and names its boundaries with
  neighbouring skills ("this begins where X ends") when they could collide.
- No unasked legal, ToS, copyright, fair-use, disclaimer or polite-throttling
  clauses. Keep only technical constraints observed to break a command and real
  secret or prompt-injection boundaries.

`tests/check.bats` covers the checker CLI contract; run it after changing
`scripts/check.sh`. `tests/test_run_evals.py` (pytest) does the same for
`scripts/run_evals.py`.

## References

| When the task involves… | Read |
|---|---|
| Writing or debugging a description / skill not triggering | [references/description.md](references/description.md) |
| Choosing instruction form, tone, degrees of freedom; a rule the agent keeps breaking | [references/instruction-forms.md](references/instruction-forms.md) |
| Running the eval harness: prompts, baselines, grading, micro-testing wording | [references/evals.md](references/evals.md) |
| Frontmatter fields, naming, layout, packaging, validation; Claude Code listing and compaction limits | [references/spec-and-packaging.md](references/spec-and-packaging.md) |

`evals/` holds this skill's own test prompts, fixture templates, and assertions -
run them per [references/evals.md](references/evals.md) when revising this
skill.
