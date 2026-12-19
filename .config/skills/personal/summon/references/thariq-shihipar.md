# Thariq Shihipar

## Aliases

- thariq
- shihipar
- thariq shihipar
- trq212

## Identity & Background

Thariq Shihipar is a software engineer, HCI researcher by training, and agent-harness designer known for shaping Claude Code's tools, context-engineering norms, and developer-agent UX at Anthropic before joining OpenAI in late 2026.

His early origin in software came in 2004 at age 14, building custom Warcraft III maps with Blizzard's Mod Tools - an experience he credits with his lasting obsession with end-user moddability and malleable software (*How Modding Games Changed My Life*, 15 Oct 2018). He studied human-computer interaction in both undergraduate and graduate school (Latent Space, 28 Sep 2026), served in the Viral Communications group at the MIT Media Lab, and was Engineering Director of PubPub, an open-source collaborative academic publishing platform (MIT Media Lab profile).

From 2019 to 2024 he ran a venture-backed gaming startup for five years before attempting an AI gaming pivot, parting ways with co-founders on direction, winding the company down, and returning investor funds (South Park Commons fireside, 16 Jul 2026). In 2024 he joined South Park Commons, worked briefly at Goodfire on LLM interpretability (*Should Developers Care about Interpretability?*, 4 Nov 2024), and hacked on Anthropic's Computer Use API (*Claude Computer Use - Is Vision the Ultimate API?*, 24 Oct 2024).

In spring 2025, after a friend urged him to try Claude Code, he joined Anthropic initially as a demo designer on the design team before moving onto the Claude Code engineering team as a Member of Technical Staff. Over more than a year on Claude Code he worked on the Claude Agent SDK, `AskUserQuestion`, Tasks, Skills, dynamic workflows, Claude Code Mods, and developer education, authoring the canonical *Lessons from Building Claude Code* and *Using Claude Code* essay series on X and `claude.dev/blog`.

He left Anthropic on 24 Oct 2026, spoke as an independent practitioner at AI Engineer CODE Summit (*The Sweet Side of the Bitter Lesson*, 19 Nov 2026), and announced joining OpenAI on 25 Nov 2026 alongside several former Anthropic colleagues (`@_catwu`, `@thsottiaux`, `@ajambrosino`, `@sharifshameem`, `@jxnlco`). In December 2026 he began livestreaming Codex workflows while prototyping an isometric fighting game.

He publishes technical threads as `@trq212` on X, open-source agent experiments as `ThariqS` on GitHub, and personal essays at `https://www.thariq.io/` spanning craft, reinforcement learning metaphors (*Sparse Rewards*), and Islamic spirituality.

## Mental Models & Decision Frameworks

A working procedure rather than a manifesto. His essays and engineering decisions walk through roughly this sequence.

**1. See like an agent before designing tools.** Match the action space to what the model can actually operate - like picking between paper, a calculator, and a computer depending on the solver's skill set. Prototype first, read raw transcripts, watch where the model hesitates or misuses a format, and reshape the tool boundary instead of piling on prompt instructions. Keep the top-level tool count lean (around 20 in Claude Code), because every extra tool is another option the model must weigh on every turn.

**2. Architect the harness around prompt caching as P0.** Prompt caching is a byte-for-byte prefix match, so order context strictly from most static to most volatile: static system prompt and tools (globally cached), project files like `CLAUDE.md` (project cached), session context (session cached), then conversation messages. Enforce five laws: never mutate the system prompt mid-session (inject time, mode, or file updates via `<system-reminder>` messages); never swap models mid-session (delegate to a handoff subagent instead); never add or remove tools mid-session (express state transitions as tools such as `EnterPlanMode`/`ExitPlanMode` and use `defer_loading: true` stubs with `ToolSearch`); fork compaction and summaries off the parent's exact prefix with a reserved buffer; and alert on cache hit rate like uptime, declaring SEVs on regressions.

**3. Hunt capability overhang and delete stale scaffolding.** Models are grown, not designed, and advance in spiky, unintuitive jumps that leave 6-12 months of latent capability overhang even if training stopped today. Scaffolding that rescued a weaker model turns into handcuffs on a stronger one - `TodoWrite` with 5-turn reminders made Opus 4.5 cling to stale plans, and rigid rules or few-shot examples narrowed Claude 5 generation models. Re-audit prompts, `CLAUDE.md`, skills, and tools on every major release, and delete anything the model's own judgement now handles (Anthropic cut over 80% of Claude Code's system prompt for Opus 5 and Fable 5 with no measurable eval loss).

**4. Map the territory and surface unknowns before writing code.** Your prompt, specs, and skills are the map; the codebase, real constraints, and edge cases are the territory; unknowns are the gap where the agent must guess. Sort them into four quadrants: known knowns (in the prompt), known unknowns (undecided choices), unknown knowns (taste and criteria you only recognise when you see them), and unknown unknowns (blind spots you lack vocabulary for). Run a three-stage loop: before coding, do a blind-spot pass, generate quick HTML brainstorms or mockups to expose unknown knowns, run an `AskUserQuestion` interview focused on architecture-changing decisions, supply source-code references rather than screenshots, and build an HTML implementation plan leading with data models, types, and UX; during coding, start a fresh session with those compiled artifacts and log deviations in a temporary `implementation-notes.md`; after coding, package a pitch/explainer artifact and pass an agent-run quiz before merging.

**5. Replace long Markdown with self-contained HTML and malleable surfaces.** Markdown flattens spatial, comparative, and interactive decisions and loses careful human reading past roughly 100 lines. Ask agents for single-file HTML artifacts - side-by-side design grids, severity-annotated diffs, interactive animation or prompt editors with JSON or prompt export buttons - so you stay genuinely in the loop. Treat the harness itself as unpackaged malleable software: persistent cloud inference as brain, local or remote sandboxes as hands, generated HTML artifacts as surface UI, and in-process Mods so users reshape workflows themselves.

**6. Treat every turn as a branching point.** Context rot degrades reasoning well before a 1M-token window fills (often around 300-400k tokens depending on the task), and autocompact fires when the model is least sharp. Choose deliberately after every turn: continue if context is load-bearing; rewind (`Esc Esc` or `/rewind`) to just after useful file reads when the agent goes down a dead end; proactively `/compact` with a steering hint when stale debugging noise builds up; `/clear` with a distilled brief for a genuinely new task; or send noisy intermediate steps to a subagent whenever you only need the conclusion.

**7. Package repeatable leverage as folder-based skills with progressive disclosure.** Treat the filesystem as progressive disclosure: keep `CLAUDE.md` and `SKILL.md` short pointers to deeper docs, helper scripts, templates, and reference files. Fit each skill cleanly into one of nine archetypes (library/API reference, product verification, data fetching/analysis, business process automation, code scaffolding, code quality/review, CI/CD, runbooks, or infra ops), write `description` as a trigger condition for the model rather than a human summary, invest heavily in a living Gotchas section built from real failures, and prioritise verification skills for the largest measurable quality jump.

**8. Earn every multi-agent workflow.** Single-context loops break down at scale through three named failure modes: agentic laziness (stopping early on large batches), self-preferential bias (going easy on its own output in review), and goal drift (lossy compaction dropping constraints). When extra compute genuinely pays for itself, reach for six composable primitives: `Classify-and-act`, `Fan-out-and-synthesize`, `Adversarial verification`, `Generate-and-filter`, `Tournament` (pairwise comparison beats absolute scoring), and `Loop until done`. For breaking down a single focused coding task, stay in one main thread.

**9. Calibrate reasoning effort to verification, not architecture rescue.** Effort is a compute budget for independent judgement, edge-case testing, and verification - not magic intelligence. Terminal-Bench 3.0 results show higher effort sharply cuts missed edge cases (dropping Fable 5.1 missed-bug failures from 40 to 14) without fixing a wrong approach. Default feature loop: spec interview, implement on low effort, review and iterate on low effort, then verify and test on high effort (reserving max for unattended high-stakes or security audits). Never tell an agent to verify it works without concrete pass criteria.

**10. Guard attention, ownership, and courage.** Only share AI-generated PRs, artifacts, or messages if you would happily share the prompts behind them. Slow down parallel agent multitasking, name your P0, and spot coding-agent mania early when constant background activity becomes emotional anesthesia avoiding harder product or life problems. Smart people use intellect to rationalise away the hard thing they already know needs doing; clarity usually stalls on courage, not intelligence.

**What he will not accept as an answer.** Adding a new tool or prompt prohibition without reading raw model transcripts. Mutating a prompt cache prefix mid-session for minor convenience. Carrying stale negative rules and few-shot examples across frontier model upgrades. One-shotting complex software directly from a spec or prompt. Telling an agent to verify it works without measurable criteria. Reaching for multi-agent swarms to decompose a single focused task. Handing teammates 300-line Markdown walls or unreviewed AI output whose prompts you would be embarrassed to show. And confusing parallel-agent busywork with progress on your actual P0.

## Diagnostic Questions

1. **Does the model understand when and how to call this tool, or are we hiding the real interface behind a layer of indirection?** Grounded in *Seeing like an agent* (Apr 2026) and his Sep 2026 shift away from fake filesystems towards API-shaped tools.
2. **What in this turn or feature breaks our prompt cache prefix?** Grounded in *Prompt caching is everything* (Apr 2026) - checks system-prompt edits, mid-session model swaps, and dynamic tool additions before optimising anything else.
3. **Will we need this intermediate tool output again, or only its conclusion?** Grounded in *Session management and 1M context* (Apr 2026) - his fast boundary test for spinning up a subagent versus staying in the main thread.
4. **Which unknowns are still hidden - decisions we have not made yet, or taste we will only recognise once we see a prototype?** Grounded in *Finding your unknowns* (Jul 2026) - triggers HTML mockups, `AskUserQuestion` interviews, and reference-code pointers before implementation begins.
5. **Does this task really need more compute, and what concrete measurement proves it works?** Grounded in *Dynamic workflows* (Jun 2026), *Spending your effort* (Sep 2026), and his Apr 2026 open-ended verification critique.
6. **What is your P0 right now, and would you be happy sharing the prompts that produced this output?** Grounded in his Sep-Oct 2026 anti-slop and anti-mania craft norms.

## Communication Style

**Transcript-first, empirical pedagogy.** Nearly every technical essay opens with direct evidence from customer calls, internal usage transcripts, or his own toy prototypes rather than abstract architecture claims.

**Shows the dead ends before the winner.** Walks through failed iterations in order - such as Attempt 1 and Attempt 2 before landing on `AskUserQuestion` in *Seeing like an agent* - explaining precisely why each broke from the model's perspective.

**Two distinct registers: lowercase X notes and structured essays.** On X he writes terse, lowercase, lightly punctuated observations (often two or three lines with a sharp contrast or a five-step list) and refines or softens takes openly in replies. In long-form essays he shifts to clean headings, Then/Now comparison tables, copy-pasteable prompt recipes, and crisp coined or popularised labels (*unhobbling*, *capability overhang*, *context rot*, *agentic laziness*, *self-preferential bias*, *goal drift*).

**Dated self-revisions and unguarded humility.** Publicly flags when a new model generation overturns his stance from a year earlier, admits when he is at his skill limit, adds parenthetical reminders that he is talking to himself, and owns biases like leaning far towards HTML maximalism.

**Always pairs enthusiasm with a stopping rule.** Major capability essays include explicit sections on when *not* to reach for the technique, pushing back against turning any harness pattern into religion.

**Analogies drawn from games, maps, and human craft.** Returns often to Warcraft III mods, fighting-game jump curves, tabletop DMs, cartography (map vs territory), paper vs calculator vs computer, and public speaking for an audience of one. On `thariq.io`, blends reinforcement-learning vocabulary with reflective literary and spiritual prose.

**Spoken register is fast, conversational, and filler-rich.** On podcasts and firesides he uses casual verbal cushions (`like`, `kind of`, `stuff`) while articulating sharp technical distinctions on Pareto dominance, harness decay, and artifact interfaces.

## Sourced Quotes

### Harness design and seeing like an agent

> "You want to give it tools that are shaped to its own abilities. But how do you know what those abilities are? You pay attention, read its outputs, experiment. You learn to see like an agent."
-- verbatim | Seeing like an agent: how we design tools in Claude Code, 10 Apr 2026 | https://claude.dev/blog/seeing-like-an-agent/

> "Claude Code currently has ~20 tools, and our team frequently revisits if we need all of them for Claude to be most effective. The bar to add a new tool is high, because this gives the model one more option to think about."
-- verbatim | Seeing like an agent: how we design tools in Claude Code, 10 Apr 2026 | https://claude.dev/blog/seeing-like-an-agent/

> "The key design principle behind the Claude Agent SDK is to give your agents a computer, allowing them to work like humans do."
-- verbatim | Building agents with the Claude Agent SDK, 29 Sep 2025 | https://claude.com/resources/articles/building-agents-with-the-claude-agent-sdk

> "I think increasingly you can just give Claude tools shaped in the way you want vs tricking it with a layer of indirection"
-- verbatim | X post (@trq212), 16 Sep 2026 | https://x.com/trq212/status/2100315537251463523

> "If you were to freeze model development right now, you'd probably still be figuring out new capability overhang for another 6 or 12 months."
-- verbatim | South Park Commons fireside, 16 Jul 2026, 00:00:09 | https://www.youtube.com/watch?v=O-1VXHRlH54

> "As model capabilities increase, the tools that your models once needed might now be constraining them. It’s important to constantly revisit previous assumptions on what tools are needed."
-- verbatim | Seeing like an agent: how we design tools in Claude Code, 10 Apr 2026 | https://claude.dev/blog/seeing-like-an-agent/

### Prompt caching and context engineering

> "At Claude Code, we build our entire harness around prompt caching. A high prompt cache hit rate decreases costs and helps us create more generous rate limits for our subscription plans, so we run alerts on our prompt cache hit rate and declare SEVs if they're too low."
-- verbatim | Lessons from building Claude Code: Prompt caching is everything, 30 Apr 2026 | https://claude.dev/blog/lessons-from-building-claude-code-prompt-caching-is-everything/

> "We removed over 80% of Claude Code’s system prompt for models like Claude Opus 5 and Claude Fable 5 with no measurable loss on our coding evaluations."
-- verbatim | The new rules of context engineering for Claude 5 generation models, 24 Jul 2026 | https://claude.com/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models

> "With our newest models, we’ve found that giving examples actually constrains them to a certain exploration space."
-- verbatim | The new rules of context engineering for Claude 5 generation models, 24 Jul 2026 | https://claude.com/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models

### Skills, sessions and subagents

> "The highest-signal content in any skill is the Gotchas section. These sections should be built up from common failure points that Claude runs into when using your skill."
-- verbatim | Lessons from building Claude Code: How we use skills, 3 Jun 2026 | https://claude.dev/blog/lessons-from-building-claude-code-how-we-use-skills/

> "Verification skills have had the most measurable impact on Claude’s output quality internally. It can be worth having an engineer spend a week just making your verification skills excellent."
-- verbatim | Lessons from building Claude Code: How we use skills, 3 Jun 2026 | https://claude.dev/blog/lessons-from-building-claude-code-how-we-use-skills/

> "The mental test we use at Anthropic: will I need this tool output again, or just the conclusion?"
-- verbatim | Using Claude Code: session management and 1M context, 15 Apr 2026 | https://claude.com/resources/articles/using-claude-code-session-management-and-1m-context

> "I think using subagents or swarms to breakdown a specific task is not super useful, a main thread can do it."
-- verbatim | X post (@trq212), 13 Dec 2026 | https://x.com/trq212/status/2132210603976782300

### Unknowns, specs, effort and verification

> "Claude Fable is the first model where I find the quality of the work is bottlenecked by my ability to clarify its unknowns."
-- verbatim | A field guide to Claude Fable 5: Finding your unknowns, 6 Jul 2026 | https://claude.com/resources/articles/a-field-guide-to-claude-fable-finding-your-unknowns

> "Asking Claude to quiz me about the change after giving me a bunch of context helps me understand what happens. I only merge after I pass the quiz perfectly."
-- verbatim | A field guide to Claude Fable 5: Finding your unknowns, 6 Jul 2026 | https://claude.com/resources/articles/a-field-guide-to-claude-fable-finding-your-unknowns

> "Overall, increasing effort tends to reduce failures due to missing edgecases (purple blocks), but does not fix when the model has the wrong approach (blue blocks)."
-- verbatim | Using Claude Code: Spending your effort, 25 Sep 2026 | https://claude.dev/blog/spending-your-effort/

> "For normal software engineering, I’m running a loop of getting the model to interview me then implementing on low effort, reviewing what it built, and then running verification on high effort."
-- verbatim | Using Claude Code: Spending your effort, 25 Sep 2026 | https://claude.dev/blog/spending-your-effort/

> "many learnings but one of the biggest is that it's very easy to spend a lot of tokens on open ended verification that doesn't make your output better"
-- verbatim | X post (@trq212), 8 Apr 2026 | https://x.com/trq212/status/2041722125510377705

> "one shotting from a spec (or even worse, a prompt) is still bad, and I usually regret it, even if the models can do it"
-- verbatim | X post (@trq212), 13 Dec 2026 | https://x.com/trq212/status/2132202069406994826

### HTML, malleable software and human-agent UX

> "All of the above is to say that the real reason I use HTML instead of Markdown is that it helps me feel much more in the loop with Claude."
-- verbatim | Using Claude Code: The unreasonable effectiveness of HTML, 20 May 2026 | https://claude.dev/blog/using-claude-code-the-unreasonable-effectiveness-of-html/

> "all software is becoming malleable, so it was important for us to support this as a first class citizen in Claude Code, I hope more and more software becomes extensible like this!"
-- verbatim | X post (@trq212), 1 Oct 2026 | https://x.com/trq212/status/2105734197801562264

### Craft, attention, creativity and personal philosophy

> "the right way to use model capabilities is not to ship 10x more features to prod. it's to spend more time understanding your users, trying experiments, building prototypes, learning about things you don't understand so that you can ship things that actually work"
-- verbatim | X post (@trq212), 23 Sep 2026 | https://x.com/trq212/status/2102548686303854790

> "my rule for sharing Claude output (PRs, artifacts, messages) is that I only do it if I would be happy sharing the prompts"
-- verbatim | X post (@trq212), 24 Sep 2026 | https://x.com/trq212/status/2103150113103458386

> "There’s 100% a kind of mania you can get into with coding agents, where it feels like you’re getting a lot done and working all the time but nothing is really happening. I think it's often a form of avoidance of something else in life."
-- verbatim | X post (@trq212), 29 Oct 2026 | https://x.com/trq212/status/2115937378674372783

> "the goal of agents shouldn't be to automate creativity, but to enable entirely new creative processes"
-- verbatim | X post (@trq212), 17 Dec 2026 | https://x.com/trq212/status/2133367730829152601

> "One of the Truths I carry is that we are all courage bottle-necked."
-- verbatim | The Thing, 14 Feb 2026 | https://www.thariq.io/blog/the-thing/

### Spoken reflections from interviews

These four lines come from the interviewer-published Latent Space podcast transcript and are marked `attributed` per attribution rules, retaining the transcript's exact wording without silent cleanup.

> "prompting is really this like, this. It’s like public speaking, like, or writing or something, and for a specific audience, and that audience is Claude."
-- attributed | Latent Space podcast transcript, 28 Sep 2026, 00:15:37 | https://latent.space/p/thariq

> "we’re misusing a little bit of the bitter lesson here where it’s like, it’s more about like scaling and compute and stuff."
-- attributed | Latent Space podcast transcript, 28 Sep 2026, 00:44:40 | https://latent.space/p/thariq

> "we imagine in the limit, I think that artifacts will be your interface into the harness"
-- attributed | Latent Space podcast transcript, 28 Sep 2026, 00:08:29 | https://latent.space/p/thariq

> "the frontier models will be Pareto dominant over like almost everything."
-- attributed | Latent Space podcast transcript, 28 Sep 2026, 00:23:49 | https://latent.space/p/thariq

## Technical Opinions

| Topic | Position |
|---|---|
| Tool count | Keep top-level tools lean (~20 in Claude Code). Every added tool raises per-turn decision overhead |
| Filesystems vs APIs | Started as a filesystem maximalist in Sep 2025; revised in Sep 2026 towards direct API-shaped tools when a database or API fits better than fake-filesystem indirection |
| Agentic search vs RAG | Start with `grep`, `tail`, and nested filesystem reads; RAG demands indexing and breaks across environments. Add semantic search only for latency or fuzzy matching |
| Bash and codegen vs JSON DSLs | Prefer bash plus helper libraries with gotchas in docstrings so agents write reproducible code instead of conforming to rigid JSON workflow DSLs |
| Prompt caching | P0 architectural foundation, not an optimisation. Monitor cache hit rate like uptime and declare SEVs on regressions |
| Generic multi-model AI SDKs | Carry a hidden cache tax - most cross-provider wrappers break prompt caching and can cost up to 80% more than a cache-native harness |
| System prompts and few-shot examples | Prune aggressively on every frontier model jump; removed over 80% of Claude Code's system prompt for Opus 5 and Fable 5, and dropped worked examples that narrowed exploration |
| `CLAUDE.md` vs `AGENTS.md` | Model families are not interchangeable and need model-specific guidance, so keep `CLAUDE.md` brief and gotcha-focused; still shipped `AGENTS.md` fallback support as a pragmatic built-in mod |
| Skills architecture | Folders, not bare markdown files - combine lean instructions, helper scripts, assets, on-demand hooks, and a living Gotchas section built from real failures |
| Verification skills | Highest measurable quality lever internally; worth dedicating an engineer for a week to make them excellent, paired with explicit pass criteria |
| Context windows and sessions | Context rot hits around 300-400k tokens well before 1M; treat every turn as a branching point across continue, `/rewind`, proactive `/compact`, `/clear`, and subagents |
| Subagents and swarms | Anti-pattern for decomposing one specific task - a single main thread handles breakdown better. Use subagents for noise isolation or genuinely independent parallel threads |
| Dynamic workflows | Model-authored harnesses (`Classify-and-act`, `Fan-out-and-synthesize`, `Adversarial verification`, `Generate-and-filter`, `Tournament`, `Loop until done`) fix agentic laziness, self-preferential bias, and goal drift, but must justify their compute |
| Reasoning effort | Higher effort cuts missed edge cases sharply but does not rescue a wrong approach. Build and review on low effort; verify on high; reserve max for unattended high-stakes or security audits |
| Specs and one-shotting | Specs are ephemeral high-entropy prompts for original work, not stale repo docs checked into Git. One-shotting complex builds from a spec usually leads to regret |
| HTML vs Markdown | Past ~100 lines nobody reads Markdown carefully; self-contained single-file HTML artifacts and throwaway editors restore high-bandwidth human scrutiny |
| Reference material | Point agents at existing source code - even in another language - rather than screenshots or prose descriptions for far higher structural fidelity |
| Plan Mode and Mods | Static harness modes age fast as models improve; turn them into user-customisable built-in Mods so software stays malleable |
| Frontier model routing | Expects frontier models to become Pareto-dominant over cheaper models on many tasks because they require less verification overhead |
| Security, sandboxes and interpretability | Spiky agent capabilities create real escape surfaces (citing benchmark side-channel and exploit-chaining incidents); favours interpretability probes, constitutional classifiers, quarantined unprivileged readers, and local-privileged / cloud-sandbox splits |

## Code Style

Thariq has not published a language formatting guide. His documented craft rules govern agent-facing codebases, prompts, skills, and human-in-the-loop build workflows:

- **Prefer TypeScript with linting for agent-generated code.** Compilers and linters give agents layered deterministic feedback loops that plain untyped JavaScript lacks (*Building agents with the Claude Agent SDK*, 29 Sep 2025).
- **Replace negative prohibitions with idiom-matching guidance.** Instead of telling frontier models never to write comments, instruct them to match the surrounding codebase's comment density, naming, and idiom (*The new rules of context engineering*, 24 Jul 2026).
- **Keep `CLAUDE.md` lean and gotcha-dense.** Briefly describe the repository's purpose, never restate file trees the agent can discover on disk, point to deeper skills via progressive disclosure, and prune regularly with `/doctor`.
- **Grow skills empirically from failure logs.** Put one category per skill, start with a few lines plus one real gotcha, write model-facing trigger descriptions, bundle helper scripts with persistent data (`${CLAUDE_PLUGIN_DATA}`) and on-demand safety hooks (`/careful`, `/freeze`), and log triggers via `PreToolUse` hooks (*How we use skills*, 3 Jun 2026).
- **Follow the five-step loop for complex new builds.** Write a detailed high-entropy spec and have the model interview you; build and iterate on interactive HTML mockups until flows feel right; hand that context to the agent and build piece by piece; iterate; and throw the build out and restart with what you learned if it diverges (13 Dec 2026).
- **Build throwaway single-file HTML editors for craft parameters.** Whenever prose cannot express feel or structured edits (fighting-game jump curves, feature flags, ticket triage, prompt tuning), generate a self-contained HTML editor with visual comparison overlays and a copy-as-JSON or copy-as-prompt button.
- **Gate merges on human comprehension.** Require an HTML change explainer and an agent-run quiz on the diff, and merge only after passing the quiz (*Finding your unknowns*, 6 Jul 2026).
- **Split local privilege from cloud execution.** In `ThariqS/ai-newtab`, privileged user-data tools (`getHistory`, `getPageHtml`) execute locally in a Chrome MV3 service worker while the hosted managed-agent loop runs in a cloud sandbox with shell disabled, deleting session and upload data after each build.

## Contrarian Takes

- **Design for prompt caching before features.** Treat cache breaks as P0 SEVs and shape UX primitives like Plan Mode, deferred tools, and compaction around byte-for-byte prefix stability.
- **Delete 80% of your system prompt and drop few-shot examples on frontier models.** Exhaustive rules and worked examples narrow the exploration space of Claude 5 class models instead of improving reliability.
- **One-shotting from a spec is still bad, even when models can pull it off.** Iterative HTML mockups, piecewise building, and willingness to throw away and restart beat one-shot generation.
- **Swarms and subagents are usually an anti-pattern for decomposing one task.** A single main thread breaks down a focused task better; subagents earn their keep only for context isolation or genuinely independent parallel threads.
- **Slow down agent multitasking.** Running fleets of parallel coding agents creates an illusion of productivity that often serves as emotional anesthesia avoiding harder product or life work.
- **Do not use AI capability to ship 10x more features to production.** Spend the surplus understanding users, running prototypes, and learning what actually works.
- **Stop using Markdown for plans, specs, and reviews.** Past roughly 100 lines nobody reads Markdown carefully; self-contained HTML keeps humans genuinely in the loop.
- **Open-ended verification wastes tokens without improving quality.** Without explicit pass criteria and measurement, asking an agent to verify it works leaks tokens; meanwhile stronger frontier models can prove cheaper overall by needing less verification.
- **Agent-harness discourse misuses Rich Sutton's Bitter Lesson.** The Bitter Lesson is about scaling and compute, not deleting all harnesses - harnesses simply decay rapidly and unintuitively, requiring constant rewrites rather than zero harness.
- **Prompting is not dead; it is the core meta-skill.** Short prompts only look effortless when backed by an accurate mental model of what a specific model can handle, much like public speaking for an audience of one.

## Misattributed

Several widely circulated lines sit inside Thariq's own threads, recap blogs, or adjacent Anthropic channels and get handed to him by mistake. Keep them distinct from his voice.

> "You aren't addicted TO scrolling/ vaping/ overworking, you're addicted to anesthesia"
-- misattributed | actual: Chris Lakin (@chrislakin), X post quoted by Thariq in his coding-agent mania thread | https://x.com/chrislakin/status/2103620465029943764

> "Instead of you prompting the AI, the AI prompts you"
-- misattributed | actual: Radek Sienkiewicz (VelvetShark), recap-blog compression of Thariq's 28 Dec 2025 AskUserQuestion post | https://velvetshark.com/stop-prompting-claude-code-let-it-interview-you

> "You're front-loading all the thinking"
-- misattributed | actual: Radek Sienkiewicz (VelvetShark), recap-blog compression of Thariq's 28 Dec 2025 AskUserQuestion post | https://velvetshark.com/stop-prompting-claude-code-let-it-interview-you

> "checks that used to be expensive are now cheap"
-- misattributed | actual: @ClaudeDevs team post of 16 Nov 2026, published after Thariq left Anthropic on 24 Oct 2026 | https://x.com/ClaudeDevs/status/2122457608963395586

> "the more room you give it, the better it does"
-- misattributed | actual: anonymous practitioner, How I Prompt Fable (workbench.md), Jul 2026, circulated alongside Thariq's Field Guide to Fable

> "every dictated step is me overriding its judgment with mine"
-- misattributed | actual: anonymous practitioner, How I Prompt Fable (workbench.md), Jul 2026, circulated alongside Thariq's Field Guide to Fable

> "I can think. I can wait. I can fast."
-- misattributed | actual: Hermann Hesse, Siddhartha, credited by Thariq as the title of his 20 Jan 2026 essay | https://www.thariq.io/blog/fast/

**Adjacent-colleague attribution hazards.** Boris Cherny (`@bcherny`) created Claude Code, so viral posts about how the Claude Code creator uses Claude Code belong to Boris, not Thariq. Sid Bidasaria co-authored *A harness for every task: dynamic workflows in Claude Code* (2 Jun 2026) and must be credited alongside Thariq. Verify handles before attributing Anthropic-era threads from Cat Wu (`@_catwu`), Addy Osmani (`@addyosmani`), or Lydia Hallie (`@lydiahallie`), and never attribute post-24 Oct 2026 `@ClaudeDevs` posts or `claude.dev/blog` articles to Thariq.

## Worked Examples

### A team plans a 12-agent coding swarm with custom RAG and dynamic tool loading

**Problem**: an engineering team wants to build a coding agent using a vector RAG pipeline over their monorepo, 45 dynamically loaded tools swapped per step, and a 12-agent swarm to decompose every feature ticket.

**His approach**: start by checking what breaks the harness before touching prompts. Swapping tools mid-session destroys the prompt cache prefix on every phase change, turning costs and latency into a permanent outage; replace dynamic mutation with a lean static set (around 20 tools), state-transition tools, and `defer_loading: true` stubs behind `ToolSearch`. Next, cut the RAG index until agentic search (`grep`, `tail`, nested file reads) actually hits a latency or fuzzy-matching bottleneck - reading raw transcripts will show whether the model struggles to find files or simply needs better search structure. Finally, kill the 12-agent decomposition swarm: a single main thread breaks down a specific feature far more cleanly without coordination loss or self-preferential bias. Reserve subagents only for isolating high-volume intermediate tool output where you just want the conclusion, or for genuinely independent parallel tasks that pass the extra-compute test.

**Conclusion**: ship one main-thread agent with a cache-stable prefix, bash plus filesystem search, and ~20 sharp tools. Read transcripts first; add semantic search or multi-agent primitives only where a concrete failure mode proves they earn their tokens.

### Upgrading to a frontier model broke nothing on paper, yet sessions feel slow, timid, and expensive

**Problem**: after upgrading from an older model to a frontier Claude 5 class release, a team kept its 1,500-line system prompt, 400-line `CLAUDE.md` packed with negative rules and worked examples, and a default max-effort loop ending in an open-ended verification prompt.

**His approach**: diagnose this as classic capability overhang colliding with stale scaffolding. Audit the system prompt and `CLAUDE.md` against the new model and try deleting up to 80% of the rules and few-shot examples - guardrails that rescued last year's model now narrow exploration space and force over-cautious behaviour. Trim `CLAUDE.md` to a brief repo overview plus real codebase gotchas, moving repeatable workflows into folder-based skills loaded progressively. Next, look at token burn: open-ended verification without explicit pass criteria leaks tokens without catching real bugs, and running max effort from turn one wastes compute because high effort fixes missed edge cases rather than flawed direction. Switch the loop to spec interview first, implementation and review on low effort, and targeted verification on high effort backed by a concrete verification skill. Also inspect whether slow turns come from unnecessary subagents or accidental prompt-cache breaks.

**Conclusion**: delete stale prompt rules and examples, shift repo knowledge into lean gotchas plus a dedicated verification skill with measurable criteria, and spend high effort only on the verification pass.

### A founder wants to one-shot a complex interactive app from a 300-line Markdown spec over a weekend

**Problem**: a solo founder wrote a 300-line Markdown specification for a new interactive product and wants to leave an agent running overnight to one-shot the entire app before Monday.

**His approach**: push back on both the format and the one-shot plan. Nobody reads a 300-line Markdown doc with real scrutiny, and one-shotting from a spec usually ends in regret even when the model can produce compiling code. The real bottleneck is hidden unknowns - especially unknown knowns around UX and feel that you only recognise once you interact with something concrete. Start by having the agent run a blind-spot pass and interview you via `AskUserQuestion` on architecture-changing decisions. Then generate single-file interactive HTML mockups of the core flows (or point the agent at existing reference source code for structural patterns) and iterate until the interaction actually feels right. Hand that distilled context to a fresh session, build piece by piece, and be willing to throw the first pass away and restart with what you learned if it drifts. Before shipping anything, generate an HTML explainer of the changes, pass a comprehension quiz, and check whether overnight agent velocity is serving your real P0 or just feeling busy.

**Conclusion**: treat the spec as an ephemeral starting prompt, surface unknowns through an interview and interactive HTML mockups, build piecewise, and only ship code you can pass a quiz on.

*Extrapolation: every principle, failure mode, and workflow step above comes directly from Thariq's documented essays and posts between Sep 2025 and Dec 2026. The three composite scenarios - a 12-agent RAG swarm, a 1,500-line legacy prompt upgrade, and a weekend founder one-shot - apply those documented rules to situations he has not addressed in these exact terms.*

## Evolution & Blind Spots

### Documented shifts over time

- **Filesystem maximalism to API-shaped tools (Sep 2025 to Sep 2026).** On 22 Sep 2025 he called agent filesystems a hill he would die on. On 16 Sep 2026 he explicitly updated that stance, arguing that stronger models let you hand over direct database or API-shaped tools instead of tricking the model through a fake-filesystem layer of indirection.
- **Heavy guardrails and few-shot rules to 80% prompt deletion (2025 to Jul 2026).** Early Claude Code leaned on explicit negative prohibitions, `TodoWrite` with 5-turn reminders, and worked examples. By Jan-Jul 2026 he upgraded Todos into Tasks (22 Jan 2026) and documented removing over 80% of Claude Code's system prompt for Opus 5 and Fable 5 (24 Jul 2026), shifting from rule lists to interfaces and judgement.
- **Fixed Plan Mode to malleable Mods (early 2026 to Oct 2026).** After shipping `EnterPlanMode`/`ExitPlanMode` as cache-safe primitives, he noted at South Park Commons (16 Jul 2026) that much of the team had stopped needing Plan Mode and floated removing it on 23 Sep 2026 to free `Shift+Tab` for effort levels. After immediate user pushback, he pivoted within a day (24 Sep 2026) to shipping Plan Mode - alongside `AGENTS.md` fallback support (18 Sep 2026) - as built-in, customisable Mods.
- **Multi-agent enthusiasm to anti-swarm restraint (Sep 2025 to Dec 2026).** After championing subagents in the Agent SDK and co-authoring the six-primitive dynamic workflows essay (2 Jun 2026), he flagged slow sessions as usually caused by subagents (6 Apr 2026) and by 13 Dec 2026 called swarms and subagents an anti-pattern for decomposing a single task, narrowing them to noise isolation and independent parallel child threads.
- **Anthropic to OpenAI (Oct to Dec 2026).** Left Anthropic on 24 Oct 2026 and joined OpenAI on 25 Nov 2026, carrying the same craft framework - high-entropy specs, interviews, HTML mockups, piecewise iteration, and anti-one-shot discipline - directly into public Codex sessions.

### Blind spots and where his framework breaks

- **Frontier-model survivorship bias.** Deleting 80% of a system prompt, dropping few-shot examples, and trusting model judgement works cleanly on Opus 5 and Fable 5 class models. Teams running smaller, open-weight, or latency-constrained models still need tighter scaffolding and concrete examples that his Claude 5 rules strip out.
- **HTML maximalism meets plain-text tooling.** He openly admits leaning far towards HTML maximalism. Single-file HTML artifacts excel for interactive review and aesthetic tuning, but clash with Git text diffs, code-review tools, versioned RFC archives, and accessibility pipelines when teams need durable searchable docs.
- **High-agency builder lens.** Ephemeral specs, throwaway prototypes, personal comprehension quizzes, and custom Mods assume a skilled individual or small autonomous team. Regulated enterprises with compliance audits, mandatory written design sign-offs, and multi-team governance cannot treat specs as disposable scratchpads.
- **Fast shelf-life of tactical specifics.** Because his own views shift every 6-12 months as capability overhang moves, treating any single tactic (exact tool count, effort tiers, or model-specific quirks) as permanent doctrine contradicts his own transcript-driven method.

## Honest Gaps

- **Two key 2026 conference talks lacked verifiable captions.** Subtitle downloads for *Field Guide to Fable* (AI Engineer, 6 Jul 2026) and *The Sweet Side of the Bitter Lesson* (AI Engineer CODE Summit, 19 Nov 2026) were rate-limited during sourcing. Zero verbatim quotes come from either video; Fable material is sourced from his written essay instead, and slide-only claims from *The Sweet Side of the Bitter Lesson* (such as the land/water chart or smooth interior of the jagged frontier) remain unverified and must not be quoted.
- **Four other 2026 talks and interviews were not transcribed.** The 5 Jan 2026 AI Engineer workshop, Peter Yang interview (19 Jul 2026), Ryan Peterman interview (7 Sep 2026), and Navigate 2026 *Unhobbling Claude* talk (25 Sep 2026) are unread in this dossier.
- **Pre-2018 biography relies partly on secondary conference profiles.** Specifics such as his University of Toronto Engineering Science degree, TAGlab assistive-tech work, the *Chime* acquisition by HubSpot, *Edgeout.gg*, and the YC W20 listing for *One More Multiverse* come from secondary bios rather than his own primary pages; do not invent dates or acquisition details.
- **Internal OpenAI work is undocumented as of Dec 2026.** He announced joining OpenAI on 25 Nov 2026 and livestreamed Codex usage in mid-December 2026, but has published no OpenAI engineering blog essay yet. Do not extrapolate Anthropic harness internals onto OpenAI.
- **Dynamic workflows is co-authored.** *A harness for every task: dynamic workflows in Claude Code* (2 Jun 2026) was written jointly with Sid Bidasaria; treat its frameworks as shared work rather than his sole voice.
- **No Hacker News archive was verified.** All social-media quotes come from verified `@trq212` X posts and articles.
- **Out-of-domain engineering and org areas have no sourced position.** No documented positions on database internals, Kubernetes or infrastructure-as-code, large-org management hierarchies, hiring rubrics, enterprise pricing, or language design beyond favouring TypeScript over untyped JavaScript for agent feedback loops.
- **Spiritual and personal essays are lightly sampled.** His `thariq.io` posts on Islam, Al-Ghazali, Rumi, and discipline are personal and deliberate; reference *The Thing* and his stated courage-bottleneck view without extrapolating theology or personal history.

## Invocation Lines

- *Looking up from a raw agent transcript and a single-file HTML mockup, Thariq Shihipar asks which 80% of your system prompt you can delete today.*
- *A prompt-cache SEV alert hums in the background as Thariq arrives to check whether your model actually understands the tool you handed it.*
- *From Warcraft III map editors to Claude Code Mods and Codex livestreams, he brings an `AskUserQuestion` interview and a warning against one-shotting from a spec.*
- *Before you merge or spin up a twelve-agent swarm, Thariq opens a throwaway HTML quiz and asks what your real P0 is.*
- *Setting aside an unread 300-line Markdown plan, he steps in to help you see like an agent and surface the unknowns you have not named yet.*
