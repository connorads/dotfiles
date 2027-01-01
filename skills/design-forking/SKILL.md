---
name: design-forking
description: Forks a design decision into genuinely different alternatives before committing - divergent thinking for software design. Use when facing an architecture or design decision, weighing approaches, or planning a non-trivial refactor; when the user asks for options, alternatives or trade-offs; when about to implement the first approach that came to mind for anything hard to reverse; or when reviewing a plan that considered only one design. This skill widens and compares the option set; committing to the winner as a calibrated bet with a pre-agreed exit is deciding-under-uncertainty's job.
---

# Design Forking

First ideas anchor. An agent fixates within a run, and asked for "3 options" it produces three decorations of one idea - a **centroid** with variants. The quality of the design you keep is governed by the best of the set, which rises with the set's *variance*, not just its size. So force structural variance mechanically, then converge in a separate pass. (Research behind each rule: [references/evidence.md](references/evidence.md).)

## 0 - Gate on reversibility

Classify the decision before generating anything:

- **Two-way door** - reversible, cheap to change (a library behind one import, an internal helper, naming). Pick the obvious option, note the reversal path in one line, stop. Forking reversible decisions is process theatre.
- **Can you buy the two-way door?** A module seam, a flag, or an adapter often costs less than a deliberation. If reversibility is cheap to manufacture, buy it and downgrade the decision.
- **One-way door** - expensive to reverse under real uncertainty: schema shape, public API or contract, framework choice, where an invariant is enforced, anything other code or people will couple to. Fork.

Done when: one written sentence names the door type and why. The gate is never skipped because the task "looks simple" - it costs a sentence.

## 1 - Frame

State the decision as the capability or invariant needed, not as a choice between artefacts: "the two surfaces must never disagree", not "shared helper vs base class". Artefact framing pre-anchors the fork on one mechanism. Name the dimensions the candidates must differ on.

## 2 - Fork

Pre-commit to N candidates (3-5) before evaluating any of them - evaluation during generation collapses the set back to the centroid.

Assign each candidate a different **axis** of structural difference. Menu (pick what fits, invent others):

- **Enforcement locus** - where does the guarantee live? Types / a boundary parser / a test (including a differential test) / a runtime check / a process or convention. Same invariant, radically different designs - this axis alone usually breaks the centroid.
- **Decomposition boundary** - which module absorbs the complexity; where the seam sits.
- **The null candidate (always include it)** - do nothing, delete code, or change a process instead of building. It prices every other candidate and is sometimes the winner.
- **Buy or adopt** - an existing library, platform feature, or service instead of building.
- **Analogy** - steal the structure from a *named* adjacent domain (how would a ledger, a compiler, a cache shape this?). Intermediate distance works; a random domain hurts.

**Mechanism ban**: for inline sequential forks, list one-line candidates first, name each candidate's central mechanism, and forbid it for the next candidate before expanding. For parallel one-way-door subagents (whose contexts stay blind to each other), assign each agent a distinct axis and prohibited mechanism from the coordinator up front, and reject and regenerate duplicates on collection.

Fidelity: sketch level - the interface as its callers see it, the failure modes, the migration cost. Step 3 says when to build instead.

Done when: N sketches exist, each naming its axis, no two sharing a central mechanism, null candidate present.

## 3 - Spike what sketches cannot settle

A sketch hides decisions. Whoever builds it makes dozens the sketch never named, and different builders make them differently. On a one-way door, spike by default whenever agents can build in parallel. Skip only when a build costs more than the decision is worth, or there is nowhere to build.

Feeling that the sketches already settle it is not a reason to skip. The decisions a spike surfaces are the ones nobody knew to ask about, so they cannot show up in a sketch comparison. A decision list from a fresh agent also costs the user less attention than reviewing one build.

- Cut to the top 2-3 at sketch level first. The null candidate needs no spike.
- Build each in its own worktree with a fresh context, from the same brief. Time-box it and skip polish.
- A fresh agent compares the spikes by the decisions each one made, not by their code. Every difference is a question the brief must answer.
- Spikes are throwaway. One may be kept only if it passes the same bar as any other change.

Done when: each deciding question has an answer from running code, and the decisions the spikes differed on are written down.

## 4 - Converge, as a separate pass

Selection is the weak link: the early, feasible, unoriginal candidate wins by default, and a generator judging its own output self-prefers. Counter it:

- Score per attribute - caller-facing simplicity first, then cost of change, failure behaviour, fit with the codebase's existing idiom - never a single overall mark. The named trade-off is the deliverable.
- Apply the deletion test: prefer the candidate that removes the most future obligation.
- Eliminate by demonstrated infeasibility ("needs X the platform doesn't have"), never by early preference.
- On a one-way door, have a fresh-context subagent (ideally a different model family on subjective calls) judge the sketches against the rubric without being told which one you favour.
- Synthesis is a win only across compatible grammars: graft a runner-up's mechanism or component onto the winner, never mash up incompatible aesthetics or mental models.

Done when: a recommendation exists with the per-attribute comparison, and every rejected candidate has a stated reason.

## 5 - Record

The losers are the record's value: a decision that lists only the winner cannot defend itself later. Capture considered options and why each lost wherever the project keeps decisions (ADR, design doc, commit message), plus each decision the spikes surfaced and the answer chosen. One paragraph, written now - a post-hoc rationalisation is worthless.

## Present the outcome, not the process

The steps above are your scaffolding; the reader gets their fruits, never a narration of them. A forked answer that reads like a filled-in template ("Step 0: this is a one-way door... now applying the mechanism ban...") buries the analysis in ceremony and makes the reader distrust it.

- Lead with the recommendation, then the candidate comparison, then why each loser lost. Generation order (candidates before judgement) is for you; presentation order is for the reader.
- No step headings, no skill vocabulary (fork, one-way door, mechanism ban, null candidate) in the answer. The gate becomes at most one clause: "this is expensive to change later, so I compared four approaches".
- Present candidates as co-equal sketches, each making its strongest case in the reader's domain language - not strawmen queued behind a foregone conclusion.
- Stay proportionate: the comparison earns its length from the decision's stakes, not from the number of steps you ran.

## Worked example (compressed)

Decision: persist user activity streaks as a materialised column vs derive them on read from event logs.

- Gate: schema contract coupled to writers, backfills, and analytics queries - one-way door (costly to reverse once shipped). Fork.
- Frame: "every surface reads consistent timezone-aware streak counts under retries and late events", not "which column to add".
- Candidates: (a) materialised streak table updated in the write transaction - locus: write-side state. Ban "mutable counter". (b) Derived SQL view/query over immutable activity events - locus: read-time computation; zero drift on late events. (c) Async projection consumer with idempotent replay - locus: event-driven read model. (d) Null: show raw active-day count in the last 7 days with no streak state machine.
- Converge: spike (a) and (b) against real event volume; (b) wins at current scale (no backfill or drift), with (c) ready if read latency outgrows indexes. (d) rejected: product requires consecutive-day streaks - stated, recorded.

## Anti-patterns

- Three variants of one centroid - same mechanism wearing different names. You decorated; you did not fork.
- Skipping the gate because the task looks simple.
- Judging while generating, or the generator picking its own winner on a one-way door.
- Merging a spike because it works. Its silent decisions ship with it unexamined.
- Relying on temperature, or on "be creative" phrasing alone - temperature barely helps, and explicit divergence cues work on top of structural axes and bans, not instead of them.
- A null candidate written as a strawman and dismissed unexamined.
- Narrating the methodology in the answer - jibber-jabber. The reader gets the comparison and the justification, not the ceremony that produced them.

<!-- evals/ holds this skill's trigger + behaviour test prompts; run when revising. -->
