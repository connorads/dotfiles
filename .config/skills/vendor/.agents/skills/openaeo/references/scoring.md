# Scoring

## Three different things

| Term | Meaning | Why it's separate |
|---|---|---|
| Mention | the answer names the brand | can be "also exists" or "avoid" |
| Recommendation | the answer presents the brand as a good choice for this buyer | this is what wins the customer |
| Citation | the answer links to the brand's own site as a source | AI can cite your blog and still recommend three competitors |

Fill each answer's `recommended` list yourself after the script runs: the brands the answer presents as a good choice for this buyer, in the order it gives them. The script can find a name; it can't tell a recommendation from a warning. The brand's label (recommended, mentioned, not named) and every recommendation number come from those lists.

- In "alternatives to X" prompts, X itself isn't recommended, even though it's named first.
- A brand named only in a caveat, a "but avoid", or a list of what exists without a verdict is mentioned, not recommended.
- If the answer says "it depends" and gives picks per situation, every pick counts, in the order given.

## Position

The brand's position is its place in the `recommended` list: "2nd of 5". Being named 7th is barely being named; report position, not just presence.

## The numbers to report

Use discovery prompts only (not branded).

- **Recommended rate:** answers recommending the brand ÷ all answers.
- **Mention rate:** answers naming the brand ÷ all answers.
- **Citation rate:** answers citing the brand's own domain ÷ all answers.
- **First place:** answers where the brand is the first recommended.
- **Share of voice:** the brand's recommendations ÷ all recommendations in the filled lists. The script shows it for every brand.

Split each by engine, by prompt `type`, and by `words` (category vs buyer).

## The words gap (Jam's main finding)

Compare the recommended rate on `category` prompts with `buyer` prompts. Jam's audits found this gap is usually the biggest finding (see `references/jam-data.md`): brands that win when people use the category's name often vanish when a buyer describes the problem in their own words. Report both numbers side by side.

## Why you lost each question

For every discovery prompt where the brand wasn't recommended, give it exactly one label. Each label has a different fix, so this is what turns the score into a plan.

| Label | What the answer shows | Usual fix |
|---|---|---|
| Open ground | recommends no vendor at all | publish the clearest answer to that exact question; nobody owns it yet |
| Not in the running | doesn't name or cite the brand | get onto the pages it cites (lists, Reddit, YouTube), or build the page type it cites |
| Cited, not picked | cites the brand's site, recommends others | fix the cited page: who it's for, pricing, a comparison, proof |
| Named, not picked | names the brand but recommends others | find the reason it gives (price, missing feature, "for enterprise") and answer it on the site and in third-party sources |
| Wrong facts | describes the brand incorrectly | fix the source page it cites (Step 4) |

Put the count of each label in the report. The biggest label is usually the first thing to fix.

## Also flag

- **Untracked competitors:** brands recommended in 2+ answers that aren't in `brand.json`.
- **Up for grabs:** answers that recommend no vendor at all. Those questions aren't won by anyone yet.
- **Searched vs from memory:** an answer with cited links probably searched the web; one with none probably answered from what the model already knew. They need different fixes. Pages and third-party lists change searched answers quickly. Answers from memory move slowly, through how widely and consistently the brand is described across the web.
- **Cited but not recommended:** answers that cite the brand's site but recommend others. Open the cited page: it's being used as a source, so it's missing the thing that would make the AI pick the brand (a clear "who it's for", pricing, a comparison).

## Honesty

- With one run per prompt, say "one sample per prompt" next to every number.
- Don't compare two runs collected differently (different engines, logged in vs out, different country).
- A brand that appears in 3 of 40 answers isn't "losing"; it may be early. Say what the answers show, not a verdict.

Deeper method (brand detection traps, position weighting, when a rank is worth showing): `knowledge/method/scoring.md` in the openaeo repo.
