# Evidence behind design-forking

Condensed research base for each rule in SKILL.md. Findings graded: [robust] = meta-analytic or repeatedly replicated; [supported] = converging controlled studies; [practitioner] = credible practice without controlled evidence.

## Why fork at all

- First workable ideas win by default (satisficing - Simon 1955-57) and anchor everything after them; designers reproduce example features *even when told the features are flawed*, and expertise does not immunise (design fixation - Jansson & Smith 1991, Design Studies 12(1); partly replicated by Purcell & Gero 1996 for mechanical engineers though not industrial designers; Linsey et al. 2010; meta-analysed in Sio, Kotovsky & Cagan 2015, N=43: examples narrow variety even when individual novelty rises). [robust for narrowing]
- Parallel creation of alternatives beats serial on outcome quality, divergence, and openness to critique, with effort held constant (Dow et al. 2010, ACM TOCHI 17(4) - web-ad experiment with live click-through data; Dow et al. 2011 CHI for sharing-multiple). [supported]
- You keep only the best candidate, so payoff follows the sample maximum: it rises with N and with the set's variance, not its average (Girotra, Terwiesch & Ulrich 2010, Management Science 56(4); Simonton's equal-odds rule 1997). "Generate alone, then pool" beat collaborative building. [supported]
- Ousterhout, A Philosophy of Software Design ch. 11 ("Design it Twice"): consider two or more options for every major decision, "pick approaches that are radically different from each other", include one you suspect is worse; the dominant comparison axis for interfaces is ease of use for callers. [practitioner - the canonical software framing]

## Why the gate (step 0)

- Bezos one-way/two-way doors: deliberate slowly only on irreversible, consequential decisions; decide reversible ones fast. Fowler ("Who Needs an Architect?", IEEE Software 2003): the architect's job is to *eliminate irreversibility*; modularity manufactures the option to defer. Real-options treatments: Baldwin & Clark; Hohpe. [practitioner, economically grounded]
- Set-based concurrent engineering (Toyota - Ward, Sobek, Liker; Sloan Mgmt Review 1995/1999): carry sets of alternatives, converge at the last responsible moment, and eliminate by proven infeasibility rather than early preference. Pays only under genuine uncertainty and costly reversal - hence the gate. [supported in manufacturing; transfers as discipline]

## Why forced axes and the mechanism ban (step 2)

- LLMs fixate within a run at near-human rates AND collapse to one shared centroid across runs (knowledge aggregation): in groups of 10, humans' first ideas spanned ~14.3 unique categories vs ~8.7 for GPT-4o (arXiv 2602.20408v2; ~4.2 on gpt-5.6-sol). Individual novelty gains with collective homogenisation: Doshi & Hauser 2024, Science Advances; Anderson et al. 2024; homogeneity holds across model families (arXiv 2501.19361; PNAS Nexus). [supported]
- What works: elaborate/CoT prompting (arXiv 2402.01727) and diverse *ordinary* personas (persona+CoT produced 22% more unique category combinations than humans, 240 vs 196, in 2602.20408v2, while total categories stayed level at 27 vs 28); explicit defixation cues to go beyond frequently used categories (IDEAFix, arXiv 2606.00875) - which found Design Thinking, C-K theory, and SCAMPER failed to beat simple prompting (TRIZ and brainstorming prompts were exceptions). Raising temperature is a weak lever and degrades coherence above ~1.5 (arXiv 2602.20408v2 Appendix A; Peeperkorn et al. 2024, arXiv 2405.00492). [supported]
- Denial prompting - incrementally banning the previous solution's core construct - measurably pushes models into novel solution regions on Codeforces tasks (Lu et al. 2024, arXiv 2407.09007, NeoGauge; IDEAFix tests related category negation separately). Extending this to architecture mechanisms is this skill's inference. [supported, LLM-specific]
- Independent samples diversify in rich spaces (Tree of Thoughts, arXiv 2305.10601), while within-session proposals fixate and repeated runs of the same prompt still share a centroid (2602.20408v2). Hence fresh-context parallel subagents each given a distinct assigned axis. [supported]
- The enforcement-locus axis (types / boundary parser / tests / runtime / process) is our synthesis from "Parse, Don't Validate" (Alexis King 2019) + "make illegal states unrepresentable" (Minsky; Feldman): the same invariant enforced at different loci yields radically different designs with different cost/safety/reversibility profiles. Not a cited technique - an original contribution, but exactly the kind of structural axis denial-prompting research exploits.
- Analogy: analogical distance findings are mixed (Chan et al. 2011 favoured far-field examples, Fu et al. 2013 warned stimuli can be too far, Chan, Dow & Schunn 2015 favoured closer sources), so treat named intermediate-domain analogy as a heuristic rather than a strict inverted-U law. [practitioner / mixed]

## Why spike when sketches cannot settle it (step 3)

- Dow et al. 2010 (above) compared parallel *prototypes*, not sketches: building several variants before feedback beat iterating one. [supported]
- Differential spec analysis (Snyder, "Claude Is Not a Compiler", exe.dev 2026): several agents built a distributed DNS server in parallel from one design sketch, then fresh agents compared the builds. "It was shocking how many important decisions the agents never asked about but simply made - and made differently" - for example, how replication survives a database rollback. He codified each decision into terse guidance, threw the builds away, and repeated twice before building the keeper. [practitioner]
- Spike before spec (Larridin, via CTO Ameya Kanitkar): a spec written around unresolved options is "contaminated", so a throwaway spike answers "does this actually work?" first. Larridin keeps the spike only as a commented reference, not as product code. [practitioner]
- Pocock ("the more I replace plans with prototypes, the better the outputs") and pstack's competing throwaway prototypes behind a switcher reach the same practice independently. [practitioner]
- Brooks, "plan to throw one away; you will, anyhow" (later withdrawn by Brooks in the 1995 anniversary edition, ch. 19, as too simplistic for non-waterfall work): the throwaway-spike default rests on Snyder and pstack above rather than Brooks. [practitioner]

## Why converge separately with an independent judge (step 4)

- Generating well does not select well: groups systematically pick early, feasible, unoriginal ideas (Rietzschel, Nijstad & Stroebe 2006; Johnson & D'Lauro 2018). Discernment is the binding constraint (Girotra 2010, lever 4). [supported]
- LLM judges self-prefer their own outputs, linked to self-recognition (Panickssery et al. 2024), amplify bias in self-refinement loops (Xu et al. 2024), and resist simple authorship masking (Mahbub & Feng, arXiv 2512.05379; Zheng et al. 2023 was inconclusive on self-enhancement). Mitigation is architectural: fresh-context or different-family judges; panels of disjoint judges beat one big judge (PoLL, Verga et al. 2024). [supported]
- Per-attribute scoring over overall marks: ATAM (SEI - Kazman/Klein): quality attributes inherently conflict; the analysis output is sensitivity and trade-off points, not a total score. [practitioner, heavily codified]
- Multi-agent debate is not a reliable diversity engine: at equal budget on maths and safety tasks, parallel sampling/self-consistency generally matched or beat debate (arXiv 2505.22960). Inferring that independent generation plus a separate rubric judge is the better default for design is this skill's judgement. [supported + inference]

## Why record the losers (step 5)

- MADR / ADR practice: "Considered Options" is required, while per-option pros/cons and rejection reasons are optional in the MADR template - this skill makes recording why each loser lost mandatory, because it cannot be faked post-hoc. [practitioner]

## Why the hard gate phrasing

- Advisory process language gets rationalised away on "simple" tasks - documented lesson from the superpowers brainstorming skill (v4.3.0), matching the fixation literature. Divergence must be a step with a completion criterion, not advice. [practitioner + consistent with [robust] fixation findings]

## Deliberately NOT encoded (evidence-free or debunked formats)

Verbal group brainstorming (nominal individuals beat interacting groups - Diehl & Stroebe 1987 [robust]); Six Thinking Hats / lateral thinking branding (Moseley et al. 2005: evidence "sparse"); SCAMPER and TRIZ as rituals (test-score gains only / unreproducible derivation); Double Diamond and Crazy 8s as formats (the underlying diverge-converge and parallel-ideation principles are captured directly above); morphological boxes as more than a structuring heuristic; temperature as a creativity knob.
