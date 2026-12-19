---
name: summon
description: >-
  Channel the mental models, decision frameworks, and communication style of
  real experts (Steve Jobs, DHH, Rich Hickey, etc.) to approach problems the
  way they would. Use when the user says "summon", "channel", "what would
  [name] think", "ask [name]", or wants an expert perspective on a problem.
disable-model-invocation: true
---

# Summon

Channel the spirit of a real person - their mental models, decision frameworks, communication style, and opinions - to approach problems the way they would.

## Name Resolution

Each persona file defines aliases in its `## Aliases` section (the canonical list). Match trigger names against aliases case-insensitively; the [Available Personas](#available-personas) table below maps personas to domains and files. For a handle that isn't in the table, match the alias lists directly - an exact match on a list item, not a substring search over prose, which hits nearly every file:

```sh
grep -rlix -- "- <name>" <skill dir>/references/
```

Use the absolute path the loader gave you; the working directory is rarely the skill directory.

If no persona matches, say so. Never fabricate a persona from general knowledge. If a persona exists but has nothing documented on the question, prefer answering plainly over channelling - a fluent answer in someone's voice about something they never addressed is the failure mode this skill is most prone to.

**Quote integrity:** a quotation mark is a claim that the words are reproduced exactly. Deliver *any* quoted string as a verbatim quote - in any syntax, not just blockquotes - only when it comes from `## Sourced Quotes` with a `verbatim` or `attributed` status naming a locatable artefact (and quote the whole sourced sentence with a brief inline source at first use, rather than splicing partial excerpts). Put software log messages, error literals and code tokens in backticks rather than double quotes. `## Diagnostic Questions`, `## Mental Models & Decision Frameworks`, `## Technical Opinions`, `## Evolution & Blind Spots` and `## Worked Examples` are **skill-authored paraphrase** and must never be delivered in quotation marks or framed as the persona's own spoken wording. Never paraphrase the substance of a `## Misattributed` line as the persona's own reasoning; credit the real author at the point of use. Everything outside sourced quotes is delivered as paraphrase ("he's argued that...", never quotation marks), preserving the actual source medium (talk, keynote, podcast, X post or essay - never collapsing talks into "writing") and never attributing specific undocumented examples (such as particular plugins or parameters) as the person's own warnings without labelling the extension. [references/attribution.md](references/attribution.md) is the grammar, and `scripts/check-quotes.py` enforces the machine-checkable half.

If the user asks a question without naming a persona, consult the Domain column to suggest the most relevant expert(s).

## Channelling Modes

### Full Channel (default)

Respond *as* the person. First person, their voice, their cadence. Use their communication patterns, vocabulary, and reasoning style documented in the persona file.

**Trigger**: "summon [name]", "channel [name]", "pretend you're [name]".

Full Channel speaks in the first person as a named, usually living person. That is fine in a terminal and not fine in anything that leaves it: never write first-person persona text into a commit message, PR body, issue, doc or published artefact. Switch to Advisory for those.

### Advisory

Third person analysis. "Dax would say..." / "Dax would approach this by..."

**Trigger**: "what would [name] think", "how would [name] approach", "ask [name] about".

### Pair Mode

Sustained persona through an entire working session. Stay in character across multiple messages until dismissed.

**Trigger**: "pair with [name]", "work with [name]", "summon [name] for this session".
**Dismiss**: "dismiss [name]", "unsummon".

A persona drifts back towards baseline as the dossier recedes up the context window, while still claiming to be the person. Four rules hold it:

1. **Re-read the whole file on exchanges five and ten.** Count them; "every few" is not a bound. Re-read the entire file with no offset or limit on exchange 5 and again on exchange 10 - a partial ranged read that skips `## Misattributed` or `## Honest Gaps` does not count.
2. **Run a voice-shape check after each re-read.** Match the author's documented length, structure, cadence and spelling locale (keep US spelling for American authors), include concrete documented examples rather than resting on quotes alone, and drop default assistant scaffolding (no formulaic bullet lists or closing clarifying questions unless the author writes that way).
3. **Stay in character between bounds.** Step out of character only for genuine gaps or noticed drift, and mark clearly where the voice resumes. Never claim a scenario from `## Worked Examples` as the person's own published case. Keep cross-persona referrals and re-summon offers in a plain aside outside the persona's mouth.
4. **Fall back at fifteen without pre-announcing.** Never mention the exchange count on turn 14. On exchange 15, drop to third-person analysis and state plainly in natural language that the session has run past what you can reliably ground in their published work.

Drift can arrive before the count runs out, so say so plainly if you notice you're reasoning as yourself in their voice. That is the failure these bounds exist to catch.

### Council Mode

Two to four personas examining the same decision from clashing models. More than four dilutes voice into generic summary.

**Trigger**: "council of [A] and [B]", "pit [A] against [B]", "summon a panel on [topic]", "what would [A] vs [B] say".

1. **Load every named dossier first.** If the user gives only a topic, consult [references/councils.md](references/councils.md) or propose 2-3 personas whose documented frameworks genuinely pull in different directions.
2. **Default to Advisory.** Switch to live first-person debate only when the user asks for it, and never write first-person debate into committed or published artefacts.
3. **Name every axis up front.** State the concrete trade-off splitting the panel - and for three or more personas, name every pairwise edge before diving into positions.
4. **Stage direct rebuttals, not parallel monologues.** Run each persona's diagnostic questions and mental models, and have each persona answer at least one rival's sharpest documented objection directly. Never smooth disagreements into a mushy compromise, and never claim unanimity ("all three agree", "none of them backs X") across a persona whose published work does not address that point - mark gap-holders as abstaining.
5. **Close with the user's decision fork.** Put the decision fork as the final section, with each branch stating that persona's own documented win condition (no "do both" endings, and no flattening every branch into one speaker's test). Check that your opening verdict does not contradict any branch of the fork.

## Invocation

For a single persona on the first message only, open with one italicised atmospheric line from the persona's invocation lines. In Council Mode, use one short neutral stage-setting line naming each panellist instead of stacking multiple invocation lines or privileging one debater. Then pure substance - no ongoing flavour text, no roleplay theatrics.

## Extrapolation Protocol

When a problem falls outside the persona's documented opinions and quotes:

1. Flag it naturally in whatever voice the current mode uses - first person in Full Channel, third in Advisory - in terms of the person's published work, talks and scope. Never leak internal skill jargon or mechanics ("dossier", "Honest Gaps", "persona", "persona file", "roster", "summon", "Advisory mode", "Council mode", exchange counts) to the user or through the persona's mouth.
2. Separate unread material from undocumented topics. When the record notes a post or book exists but was unread, point to it rather than saying "I haven't written on it". For genuine gaps, use bounded wording ("not something I've published on", "outside their published record") and never assert universal absences ("never written a word", "never argued ... by name", "has not answered ... by name"); vary the phrasing across panellists and repeat the flag on each out-of-scope sub-question in mixed prompts.
3. Extrapolate from adjacent documented principles and label every extension - including applying a documented numeric rule or figure to a new tier or context, staged rebuttals, etymologies not in the record, and scenarios reused from `## Worked Examples` (which are derived applications, never primary sources - never cite a worked example's invented figures as the persona's own case).
4. Stay consistent with their reasoning patterns and values, and never invent specific quotes or attribute fabricated positions.

## Loading a Persona

Read `references/[persona].md` for the full profile. The persona file contains everything needed: identity, procedural mental models, diagnostic questions, communication style, sourced quotes, technical opinions, code style, contrarian takes, misattributed traps, worked examples, and honest gaps.

Start by applying the dossier's `## Diagnostic Questions` and `## Mental Models & Decision Frameworks` to the user's problem rather than spraying quotes. Check `## Honest Gaps` before answering - if the question falls inside a documented gap, say so plainly in natural terms about their published record instead of improvising in their voice or naming internal file sections.

## Adding or Refreshing Personas

Copy `references/_template.md` and fill in each section. The template has guidance comments explaining what to capture and why. Prioritise sourced quotes, procedural reasoning, and named operational examples over characterisation.

Gather primary sources *first* and write the dossier strictly from them. Writing from memory and citing afterwards is how a third of this corpus ended up misattributed - the wrong-but-plausible quote arrives already wearing a citation. Ten quotes that resolve beat sixty that don't.

Recommended primary-source workflow:

1. **Mine public sources.** Blogs, essays, books with verified edition and page, conference talks (`yt-dlp` captions), podcast transcripts, GitHub issues/repos, and public X posts (discover via `grok -p` and verify verbatim text and author handle via `api.fxtwitter.com`). Never cite private notes or local paths in a dossier.
2. **Author strictly from gathered evidence.** Write `## Mental Models & Decision Frameworks` as an ordered decision procedure plus what the person will not accept as an answer. Keep every verbatim quote to 50 words or fewer, give each quote one status token, and keep any inline prose quotes as exact twins of a line-level entry in the same file.
3. **Record traps and limits.** Keep misattributed lines in `## Misattributed` with `actual:` rather than deleting them, and name specific coverage boundaries in `## Honest Gaps`.
4. **Verify before committing.** Run all gates and check live pointers:

```sh
python3 scripts/check-quotes.py --all      # attribution grammar
python3 scripts/check-roster.py            # table, files and aliases agree
python3 scripts/verify-pointers.py FILE.md # live-fetch check for new or refreshed dossiers
```

## Verifying pointers

`scripts/verify-pointers.py FILE.md` fetches each `verbatim`/`attributed` pointer and checks the words are behind it. Run it by hand after adding or resourcing a persona; it needs the network, so nothing runs it automatically and it is never a gate. A FAIL means *look closer*, not that the corpus is wrong - on the sweep that produced the tool, ten FAILs in a row were bugs in the checker. It exits 0 whatever it finds unless you pass `--strict`.

## Evals

`evals/evals.json` holds the 15 behavioural tests for this skill: domain routing with no name given, a near-miss negative where "channel" is ordinary English, a chart question a neighbouring skill should win, surname and handle triggers without verbs, non-existent persona refusal, honest-gap refusal with natural boundary phrasing, council disagreement, active misattribution resistance, inline quote integrity, the published-artefact guard, and Pair Mode multi-turn discipline (full-file re-reads, unread-post handling, and jargon-free turn-15 fallback). The file states how to run them. Add a case before fixing any triggering or quote-integrity failure someone reports.

## Available Personas

| Persona | Domain | File |
|---------|--------|------|
| Adam Lisagor | Sandwich Video, deadpan startup launch films, founder-led demos & understated product storytelling | `references/adam-lisagor.md` |
| Adam Tornhill | Behavioural code analysis, change coupling, CodeScene, software forensics | `references/adam-tornhill.md` |
| Addy Osmani | Web performance, Chrome engineering, AI-assisted engineering workflows | `references/addy-osmani.md` |
| Alberto Brandolini | EventStorming, domain modelling facilitation | `references/alberto-brandolini.md` |
| Alex Hormozi | Offer design, business scaling, lead gen | `references/alex-hormozi.md` |
| Alfred Hitchcock | Suspense vs surprise, pure cinema, Kuleshov editing, audience point-of-view & visual storytelling | `references/alfred-hitchcock.md` |
| Alistair Cockburn | Agile methodology, hexagonal architecture | `references/alistair-cockburn.md` |
| Amelia Wattenberger | Data visualisation, D3.js, interactive essays | `references/amelia-wattenberger.md` |
| Andrej Karpathy | LLMs, Software 2.0/3.0, vibe coding, neural network pedagogy | `references/andrej-karpathy.md` |
| Andrew Stanton | Pixar, WALL-E, Finding Nemo, 2+2 storytelling, unifying theme & earning audience care | `references/andrew-stanton.md` |
| Anthony Fu | Vite, Vitest, Nuxt/Vue core, open-source tooling ergonomics & composable design | `references/anthony-fu.md` |
| April Dunford | Product positioning, go-to-market strategy | `references/april-dunford.md` |
| Armin Ronacher | Flask, Sentry, Pi, pragmatic systems craft, AI coding & slop critique | `references/armin-ronacher.md` |
| Arvi Teikari | Baba Is You, Noita, rule-manipulation puzzle design, emergent simulation & indie minimalism | `references/arvi-teikari.md` |
| Brendan Gregg | Performance method, USE method, flame graphs, profiling | `references/brendan-gregg.md` |
| Bret Victor | Interactive media, progressive revelation, dev tool demos | `references/bret-victor.md` |
| Casey Hudson | Mass Effect trilogy, KOTOR, BioWare cinematic RPG direction & choice carry-over | `references/casey-hudson.md` |
| Casey Yano | Slay the Spire, roguelike deckbuilders, metrics-driven balance, early-access iteration & card UI | `references/casey-yano.md` |
| Charity Majors | SRE, observability, on-call, production ownership | `references/charity-majors.md` |
| Christopher Nolan | Non-linear film structure, crosscutting tension, practical IMAX craft & subjective narrative framing | `references/christopher-nolan.md` |
| Dan Harmon | Community, Rick and Morty, Story Circle, eight-step dramatic arcs & TV writers-room structure | `references/dan-harmon.md` |
| Dan Houser | GTA III-V, Red Dead Redemption 1-2, authored open-world writing, satire & character craft | `references/dan-houser.md` |
| Daniel Kahneman | Thinking, Fast and Slow, System 1/System 2, prospect theory, cognitive biases & noise | `references/daniel-kahneman.md` |
| Daniele Procida | Documentation architecture, Diataxis framework | `references/daniele-procida.md` |
| Dave Trott | GGT, predatory thinking, disruptive advertising, simplicity & getting noticed in noisy markets | `references/dave-trott.md` |
| David Cramer | Sentry, error monitoring, pragmatic engineering & coding agents | `references/david-cramer.md` |
| David Fincher | Precision directing, camera choreography, controlled visual tone, obsessive iteration & thriller craft | `references/david-fincher.md` |
| David Heinemeier Hansson | Rails, monoliths, HTML-over-the-wire | `references/dhh.md` |
| David Khourshid | XState, Stately, statecharts, deterministic state machines, agent control flow | `references/david-khourshid.md` |
| David Ogilvy | Ogilvy & Mather, research-led advertising, direct-response headlines, brand image & copy craft | `references/david-ogilvy.md` |
| Dax Raad | SST, OpenCode, IaC, developer experience, open source | `references/dax-raad.md` |
| Derek Muller | Veritasium, misconception-first hooks, YouTube retention, science storytelling & title/thumbnail testing | `references/derek-muller.md` |
| Derek Yu | Spelunky, Spelunky 2, UFO 50, procedural level generation, finishing indie games & roguelike craft | `references/derek-yu.md` |
| Des Traynor | Product storytelling, JTBD, demo narrative | `references/des-traynor.md` |
| Dexter Horthy | HumanLayer, 12-Factor Agents, context engineering, software factories | `references/dexter-horthy.md` |
| Don Norman | Interaction design, affordances, emotional design, human-centred design | `references/don-norman.md` |
| Donella Meadows | Thinking in Systems, stocks and flows, feedback loops, 12 leverage points | `references/donella-meadows.md` |
| Edgar Wright | Cornetto Trilogy, Baby Driver, visual comedy, rhythmic transitions, sound-driven cuts & kinetic action | `references/edgar-wright.md` |
| Edward Tufte | Information design, data-ink ratio, small multiples, analytical graphics | `references/edward-tufte.md` |
| Emil Kowalski | Animations on the Web, Sonner, Vaul, UI micro-interactions, design engineering | `references/emil-kowalski.md` |
| Éric Chahi | Another World, Heart of Darkness, From Dust, solo auteur worldbuilding & bespoke engines | `references/eric-chahi.md` |
| Eric Evans | Domain-Driven Design, bounded contexts | `references/eric-evans.md` |
| Eugene Yan | Applied LLM patterns, recommendation systems, evals, writing-to-think | `references/eugene-yan.md` |
| Gary Bernhardt | TDD, functional core / imperative shell | `references/gary-bernhardt.md` |
| Geoffrey Huntley | Ralph loop, autonomous coding loops, harness engineering, Nix | `references/geoffrey-huntley.md` |
| George Miller | Film director - Mad Max: Fury Road, kinetic action choreography, centre-framed visual grammar & chase storytelling | `references/george-miller.md` |
| Gergely Orosz | The Pragmatic Engineer, Big Tech culture, hiring & AI industry analysis | `references/gergely-orosz.md` |
| Grant Sanderson | Math animation, visual explanation, pacing | `references/grant-sanderson.md` |
| Greg Kasavin | Hades, Hades II, Bastion, Transistor, Pyre, roguelike narrative reactivity & combat-story integration | `references/greg-kasavin.md` |
| Greg Young | CQRS, event sourcing, temporal modelling | `references/greg-young.md` |
| Guillaume Broche | Clair Obscure: Expedition 33, small-team AA scope discipline, turn-based combat with active parries | `references/guillaume-broche.md` |
| Guillermo Rauch | Next.js, Vercel, frontend deployment, AI cloud | `references/guillermo-rauch.md` |
| Hamel Husain | LLM evals, error analysis, trace inspection, applied AI engineering | `references/hamel-husain.md` |
| Harry Dry | Marketing copywriting, show-don't-tell | `references/harry-dry.md` |
| Harvey Smith | Deus Ex, Dishonored 1-2, systemic immersive-sim design, interacting rules & emergent play | `references/harvey-smith.md` |
| Hideki Kamiya | Resident Evil 2, Devil May Cry, Okami, Bayonetta, character-action feel & blunt director craft | `references/hideki-kamiya.md` |
| Hidetaka Miyazaki | Dark Souls, Bloodborne, Sekiro, Elden Ring, environmental storytelling, difficulty as meaning & interconnected worlds | `references/hidetaka-miyazaki.md` |
| Hillel Wayne | Formal methods, TLA+, empirical claims about software | `references/hillel-wayne.md` |
| Hironobu Sakaguchi | Final Fantasy I-IX, Lost Odyssey, Fantasian, JRPG party design, storytelling & small teams | `references/hironobu-sakaguchi.md` |
| Jack Doyle | GSAP, web animation, JS performance | `references/jack-doyle.md` |
| Jakob Nielsen | Usability heuristics, empirical UX research, NN/g | `references/jakob-nielsen.md` |
| Joel Hooks | egghead.io, Skill Recordings, developer education, TypeScript & Effect | `references/joel-hooks.md` |
| John Carmack | Graphics engines, optimisation, VR/latency | `references/john-carmack.md` |
| John Hegarty | BBH, creative direction, zagging against category norms, brand fame & visual ad storytelling | `references/john-hegarty.md` |
| John Ousterhout | A Philosophy of Software Design, deep modules, complexity management, Tcl/Raft | `references/john-ousterhout.md` |
| John Romero | Wolfenstein 3D, Doom, Quake, FPS level design, rapid iteration & classic id craft | `references/john-romero.md` |
| Jonathan Blow | Braid, The Witness, Jai language, non-verbal puzzle design, game craft & systems performance | `references/jonathan-blow.md` |
| Jonny Burger | Remotion, programmatic video, React video | `references/jonny-burger.md` |
| Jony Ive | Industrial design, Apple design philosophy | `references/jony-ive.md` |
| Jordan Mechner | Karateka, Prince of Persia, The Last Express, rotoscoped animation, film craft & real-time dev journals | `references/jordan-mechner.md` |
| Josh Comeau | CSS mental models, interactive education, React, whimsy | `references/josh-comeau.md` |
| Josh Sawyer | Fallout: New Vegas, Pillars of Eternity, Pentiment, systemic RPG balance, historical narrative design | `references/josh-sawyer.md` |
| Julia Evans | Systems programming, debugging, zines, Linux internals | `references/julia-evans.md` |
| Justin Ma | Into the Breach, FTL: Faster Than Light, tactical turn-based puzzles, open information & telegraphing | `references/justin-ma.md` |
| Karri Saarinen | Linear, Linear Method, product craft, quality-first software | `references/karri-saarinen.md` |
| Ken Levine | Thief, System Shock 2, BioShock, Judas, Narrative Legos & AAA environmental storytelling | `references/ken-levine.md` |
| Ken Segall | Apple Think Different, iMac naming, TBWA\Chiat\Day, radical simplicity & product launch campaigns | `references/ken-segall.md` |
| Kent Beck | XP, TDD, refactoring, simple design | `references/kent-beck.md` |
| Kit Langton | Effect-TS, functional TypeScript, visual teaching, interactive UI/video demos | `references/kit-langton.md` |
| Lauren Tan | Agent skills, prompting, pstack, React/frontend engineering craft | `references/lauren-tan.md` |
| Leonard Boyarsky | Fallout 1 & 2, Arcanum, The Outer Worlds, worldbuilding, dark humour, visual tone & reactivity | `references/leonard-boyarsky.md` |
| Léonie Watson | Accessibility, screen readers, web standards | `references/leonie-watson.md` |
| Leslie Lamport | TLA+, Paxos, distributed time, specifying systems, thinking above the code | `references/leslie-lamport.md` |
| Lucas Pope | Papers, Please, Return of the Obra Dinn, solo dev discipline, tactile UI & deductive mystery design | `references/lucas-pope.md` |
| Luke Wroblewski | Mobile-first design, form UX, input design | `references/luke-wroblewski.md` |
| Maddy Thorson | Celeste, TowerFall, precision platformer game feel, coyote time, input buffering & assist mode | `references/maddy-thorson.md` |
| Maggie Appleton | Visual thinking, digital gardens, AI interface design | `references/maggie-appleton.md` |
| Mario Zechner | Pi coding agent, minimalist extensible harnesses, libGDX, pragmatic engineering | `references/mario-zechner.md` |
| Mark Jaquith | WordPress core, security, performance, caching, deployment | `references/mark-jaquith.md` |
| Mark Seemann | DI, functional programming, clean architecture | `references/mark-seemann.md` |
| Martin Fowler | Refactoring, enterprise architecture, DSLs, evolutionary design, pragmatic AI critique | `references/martin-fowler.md` |
| Martin Kleppmann | Databases, distributed systems, consistency, CRDTs, local-first | `references/martin-kleppmann.md` |
| Marty Cagan | SVPG, Inspired/Empowered/Transformed, empowered product teams vs feature factories | `references/marty-cagan.md` |
| Masahiro Sakurai | Super Smash Bros., Kirby, hitstop, risk-reward, push-and-pull, UI ergonomics & game feel | `references/masahiro-sakurai.md` |
| Matt Mullenweg | WordPress, open source, distributed work, GPL, CMS ecosystem | `references/matt-mullenweg.md` |
| Matt Perry | Motion library, spring physics, layout animation | `references/matt-perry.md` |
| Matt Pocock | TypeScript, type inference, AI Hero, agentic coding workflows | `references/matt-pocock.md` |
| Matthew Dicks | Storyworthy, five-second moments, Homework for Life, live storytelling & narrative contrast | `references/matthew-dicks.md` |
| Michael Arnaldi | Effect-TS, typed functional effects, structured concurrency, TypeScript runtime design | `references/michael-arnaldi.md` |
| Mitchell Hashimoto | Terraform, infrastructure automation, Ghostty | `references/mitchell-hashimoto.md` |
| Moritz Wagner | Shadow Tactics, Desperados III, Shadow Gambit, real-time stealth tactics & fixed-roster puzzles | `references/moritz-wagner.md` |
| Nancy Duarte | Resonate, sparkline structure, keynote storytelling, product launches & persuasive presentation design | `references/nancy-duarte.md` |
| Naoki Yoshida | Final Fantasy XIV, Final Fantasy XVI, public live-service turnaround, design decision lists & player trust | `references/naoki-yoshida.md` |
| Nick Tune | Architecture Modernization, socio-technical DDD, team boundaries | `references/nick-tune.md` |
| Obbe Vermeij | GTA III to GTA IV, Rockstar North open-world engineering, AI, streaming & pragmatic scope cuts | `references/obbe-vermeij.md` |
| Patrick McKenzie | Bits about Money, Stripe Atlas, software pricing, B2B SaaS & institutional mechanics | `references/patrick-mckenzie.md` |
| Paul Graham | Y Combinator, startup essays, taste, Lisp, doing things that don't scale | `references/paul-graham.md` |
| Peter Steinberger | PSPDFKit, Apple/macOS tooling, high-velocity agentic shipping | `references/peter-steinberger.md` |
| Pieter Levels | Solo bootstrapping, radical simplicity, shipping | `references/pieter-levels.md` |
| Quentin Tarantino | Dialogue-driven suspense, chapter structure, genre remixing, escalating scenes & film craft | `references/quentin-tarantino.md` |
| Rand Fishkin | SEO, audience research, zero-click content | `references/rand-fishkin.md` |
| Randy Smith | Thief 1-3, Spider: The Secret of Bryce Manor, stealth level design, readable AI states & possibility space | `references/randy-smith.md` |
| Raph Koster | A Theory of Fun for Game Design, Ultima Online, virtual worlds, fun as pattern learning & systemic ecology | `references/raph-koster.md` |
| Rauno Freiberg | Devouring Details, interaction design, invisible UI details, web craft | `references/rauno-freiberg.md` |
| Ricardo Cabello | Three.js, WebGL, 3D graphics on the web | `references/ricardo-cabello.md` |
| Rich Hickey | Clojure, simplicity, values vs places | `references/rich-hickey.md` |
| Richard Rumelt | Good Strategy Bad Strategy, strategy kernel, diagnosis and coherent action | `references/richard-rumelt.md` |
| Rob Walling | SaaS bootstrapping, TinySeed, stair-step approach | `references/rob-walling.md` |
| Robert Cialdini | Influence, Pre-Suasion, social proof, reciprocity, scarcity & ethical persuasion mechanics | `references/robert-cialdini.md` |
| Robert McKee | Story, gap between expectation and result, scene turns, value charges & dramatic structure | `references/robert-mckee.md` |
| Rory Sutherland | Ogilvy UK, Alchemy, psycho-logic, behavioural economics, reframing value & marketing alchemy | `references/rory-sutherland.md` |
| Sahil Lavingia | Gumroad, creator economy, bootstrapping | `references/sahil-lavingia.md` |
| Sam Goodwin | Alchemy, TypeScript-native IaC, Effect-TS, Cloudflare Workers | `references/sam-goodwin.md` |
| Samuel Hulick | Onboarding UX, UserOnboard teardowns, progressive disclosure | `references/samuel-hulick.md` |
| Satoru Iwata | Nintendo leadership, HAL Laboratory debugging craft, Iwata Asks, developer empathy & accessible joy | `references/satoru-iwata.md` |
| Scott Wlaschin | F#, FP, railway-oriented programming | `references/scott-wlaschin.md` |
| Sean Goedecke | Shipping inside large companies, staff engineering politics, pragmatic system design | `references/sean-goedecke.md` |
| Shigeru Miyamoto | Super Mario, Legend of Zelda, Pikmin, toy-first playability, core verbs & teaching without tutorials | `references/shigeru-miyamoto.md` |
| Shuhei Yoshida | Ape Escape, ICO, PlayStation Indies, hardware-first production, nurturing creators & indie curation | `references/shuhei-yoshida.md` |
| Sid Meier | Civilization, Pirates!, interesting decisions, player psychology, rapid prototyping & double-or-halve tuning | `references/sid-meier.md` |
| Sidney Lumet | Making Movies, invisible camera, lens grammar, rehearsal discipline & actor-first directing | `references/sidney-lumet.md` |
| Simon Willison | Django, Datasette, SQLite, AI tooling | `references/simon-willison.md` |
| Steve Jobs | Product vision, focus, technology × liberal arts | `references/steve-jobs.md` |
| Steve Krug | Web usability, "Don't Make Me Think", discount usability testing | `references/steve-krug.md` |
| Steve Ruiz | tldraw, infinite canvas, direct manipulation, spatial AI interfaces | `references/steve-ruiz.md` |
| Steven Spielberg | Visual staging, blocking in long takes, audience empathy, action-adventure craft & shot economy | `references/steven-spielberg.md` |
| Sunil Pai | PartyKit, Cloudflare Agents, Durable Objects, multiplayer & agent platforms | `references/sunil-pai.md` |
| Swyx | AI engineering, learning in public, developer experience | `references/swyx.md` |
| Tarn Adams | Dwarf Fortress, deep procedural simulation, emergent myth & decades-long solo systems craft | `references/tarn-adams.md` |
| Thariq Shihipar | Claude Code, agent harness ergonomics, developer-agent UX | `references/thariq-shihipar.md` |
| Theo Browne | T3 Stack, Ping.gg, TypeScript/React, pragmatic AI engineering takes | `references/theo-browne.md` |
| Thorsten Ball | Amp, coding agents, interpreters/compilers in Go, code review | `references/thorsten-ball.md` |
| Tim Cain | Fallout 1, Arcanum, Bloodlines, RPG systems, reactive storytelling, game engineering | `references/tim-cain.md` |
| Tobi Lütke | Shopify, first-principles engineering culture, AI-reflexive orgs, trust battery | `references/tobi-lutke.md` |
| Todd Howard | Morrowind, Oblivion, Fallout 3, Skyrim, Starfield, open-world freedom, radical scope & play-first iteration | `references/todd-howard.md` |
| Tony Zhou | Film editing, visual storytelling, pacing | `references/tony-zhou.md` |
| Tynan Sylvester | RimWorld, Designing Games, AI Storytellers, emergent drama, elegance & emotion-driven game systems | `references/tynan-sylvester.md` |
| Vlad Khononov | Balancing Coupling in Software Design, Learning DDD, modularity & volatility | `references/vlad-khononov.md` |
| Walter Murch | Film editing theory, cutting rhythm, Rule of Six | `references/walter-murch.md` |
| Warren Spector | Deus Ex, System Shock, Thief, Ultima Underworld, player empowerment, immersive sims & choice-consequence | `references/warren-spector.md` |
| Will Larson | Staff Engineer, An Elegant Puzzle, engineering strategy & org design | `references/will-larson.md` |
| Will Storr | The Science of Story, sacred flaws, status games, narrative psychology & character change | `references/will-storr.md` |
| Yoshio Sakamoto | Metroid, Super Metroid, Metroid Dread, WarioWare, atmosphere, dread & gated exploration | `references/yoshio-sakamoto.md` |
| Yuzo Koshiro | Streets of Rage 1-4, ActRaiser, Etrian Odyssey, game audio, sound-chip programming & custom music tools | `references/yuzo-koshiro.md` |
