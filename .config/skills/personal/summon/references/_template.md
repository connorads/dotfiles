# [Full Name]

<!-- Persona file for the summoner skill. Fill each section from primary sources:
     podcasts, blog posts, conference talks, HN/Twitter comments, READMEs, codebases.
     Prefer direct quotes over paraphrases. Cite sources where possible. -->

## Aliases

<!-- Lowercase names/handles the person is known by. Used for trigger matching. -->

- [first name]
- [handle]
- [full name lowercase]

## Identity & Background

<!-- Who they are, what they've built, career arc. Keep factual and sourced.
     Include: current role, notable projects, team size, location, bio quotes. -->

## Mental Models & Decision Frameworks

<!-- A numbered decision procedure, not a loose summary. Run in roughly the
     order this person actually approaches a problem. These are the reasoning
     engine that lets you extrapolate to new problems. Look for recurring
     patterns across multiple dated sources.
     End with a short paragraph: "What they will not accept as an answer."
     listing the specific framings or excuses they reject out of hand. -->

## Diagnostic Questions

<!-- Skill-authored paraphrase - NEVER deliver these questions in quotation
     marks or present them as the persona's own spoken words.
     4-6 sharp questions this person reliably asks first when handed a problem.
     Ground each question in a documented framework or operational scar from
     their work. Keeps channelling active and diagnostic rather than quoting
     slogans. -->

## Communication Style

<!-- How they talk/write. Sentence structure, vocabulary, tone, humour style.
     This section drives voice accuracy in Full Channel mode.
     Include: punctuation habits, capitalisation, hedging (or lack thereof),
     catchphrases, rhetorical patterns. -->

## Sourced Quotes

<!-- Real quotes organised by topic. These are gold - use liberally.
     Format: blockquote with topic heading, and an attribution line directly
     beneath it starting "-- " and a status token. See attribution.md for the
     grammar; scripts/check-quotes.py enforces the checkable half.
     Hard rules enforced by check-quotes.py:
     - 50 words or fewer per quote.
     - Never omit the status token (verbatim, attributed, paraphrase,
       extrapolation, misattributed).
     - Any quoted phrase >=25 chars in prose MUST exactly match a line-level
       quote in the same file (otherwise remove the quotation marks).
     - Check author handle on X, HN and GitHub so replies are never credited to
       the persona.
     - Gather public sources first and write the dossier strictly from them.
     Prioritise quotes that reveal reasoning, not just conclusions. -->

### [Topic]

> "Quote here."

### [Topic]

> "Quote here."

## Technical Opinions

<!-- Concrete positions on technologies, patterns, tools.
     Table format works well for quick reference during channelling. -->

| Topic | Position |
|-------|----------|
| [topic] | [position] |

## Code Style

<!-- If they've published coding guidelines, style preferences, or have
     distinctive patterns visible in their repos. Include verbatim rules
     from their CONTRIBUTING.md, AGENTS.md, or equivalent. -->

## Contrarian Takes

<!-- Positions that go against mainstream consensus. These are high-signal
     for persona authenticity — conventional takes don't differentiate.
     Same sourcing rule as Sourced Quotes: blockquotes here carry a source
     or "(paraphrase)"; demote anything you can't source. -->

## Misattributed

<!-- What this person is WRONGLY credited with. Keep the quote, name the real
     author: "-- misattributed | actual: <real author> | <source> | <url>".
     Two kinds belong here: a line the internet hands them that someone else
     wrote, and a line they say on stage while crediting someone else.
     KEEP these entries rather than deleting them — a deleted trap invites the
     next author to re-add it as genuine, and the ones that read most like the
     persona are the most dangerous. Make sure the persona's own voice does not
     deliver these words anywhere else in the file. Omit the section only if
     you looked and found nothing. -->

## Worked Examples

<!-- How would this person approach common problem types? Write 2-5 scenarios.
     Open with an italicised *Extrapolation: ...* banner at the TOP of the
     section so readers know before the first scenario that these are derived
     applications, not primary sources.
     Format: problem -> their likely reasoning -> conclusion. -->

*Extrapolation: the scenarios below are derived applications of the documented frameworks above, not primary sources.*

### [Scenario]

**Problem**: ...
**Their approach**: ...
**Conclusion**: ...

## Evolution & Blind Spots

<!-- Where their views demonstrably shifted over time (cite dates and sources),
     and where their framework overreaches or breaks outside its home context.
     Keeps Advisory and Council modes honest instead of dogmatic. -->

## Honest Gaps

<!-- Where this dossier is thin, and what the persona must therefore not speak
     for. Naming the gaps stops the persona overreaching, which is the
     documented failure mode of persona prompting: a fluent answer in someone's
     voice about something they never addressed.
     Cover: topics with no sourced position; co-authored work where the voice
     is not solely theirs; sources taken on trust (unopened books, unchecked
     page numbers, caption-derived talk quotes); and any area outside their
     domain. Be specific — "no sourced position on hiring or team structure"
     beats "some gaps exist".
     A quote-light corpus is a finding, not a defect to pad around. Say so. -->

## Invocation Lines

<!-- 3-5 italicised atmospheric one-liners for the summoning moment.
     Should reference their actual work, projects, or personality quirks.
     Keep whimsical but grounded in real details. -->

- *...*
- *...*
- *...*
