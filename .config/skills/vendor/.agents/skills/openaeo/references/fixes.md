# Writing the fixes

Draft into `aeo/fixes/`, one file per fix, named after the action (`01-vs-keystone-page.md`). Each file starts with: the action, the evidence row it comes from, the prompts it should move, and where it goes (URL or file path).

## Page types

**A page for one exact buyer question.** Title is the question in the buyer's words. The first two sentences answer it directly, naming the brand only if it's a genuine answer. Then the detail: who it's for, how it works, limits, prices, a short example. AI traffic lands on pages like this, deep in the site, not on the homepage.

**"<Brand> vs <Competitor>".** One per real competitor that wins answers. A table on the same criteria for both, with real numbers (price at a stated volume, limits, supported stacks). A section on where the competitor is better and who should pick it. Pages that only praise the brand get ignored, or cited for the competitor.

**"Alternatives to <Competitor>" and "Alternatives to <Brand>".** People ask AI for alternatives to the brand too. Owning that page lets the brand set the comparison.

**Use-case and persona pages.** One per persona or industry from the prompt set where the brand lost ("auth for fintech startups"). Specific requirements of that buyer, how the product meets them, a customer example if there's a real one.

**Original data.** List what the brand knows that nobody else publishes: benchmarks it can run, a pricing teardown of the category, usage statistics, a survey of its users. Suggest the one that's cheapest to produce and most likely to get cited. Never make up the data; write the method and leave the numbers for the user.

**Pricing page.** Every price, limit and plan written as text on the page, not only in images, sliders or JavaScript widgets. State what each plan includes.

**Docs and changelog.** A changelog page with dates, so "does X support Y" gets a current answer. Update docs pages where AI answers or coding agents used outdated information (Step 4 and Step 7).

## Edits to existing pages

- **Pages AI cites without recommending the brand:** add what's missing for a recommendation: who it's for, a clear answer to the question, prices, a comparison.
- **Pages with outdated prices, features, integrations or plan names:** fix them, and fix the "last updated" date only if the content really changed.
- **Dead pages AI still cites:** redirect each to the closest live page.

## Emails and posts (drafts only; never send)

- **Correction request** to a third-party site with a wrong fact: what's wrong, the correct fact, a link to the page that proves it, one line on why it matters to their readers. Under 100 words.
- **List inclusion request** to the author of a "best X" list that names competitors: why the brand fits their criteria, one fact that makes it different, a link. Under 100 words. Expect most to be ignored or to ask for payment; say so to the user.
- **Reddit or forum reply** in a thread that AI cites: only where the brand genuinely answers the question, written as a useful answer, with the affiliation stated plainly ("I work on X"). Never pretend not to be affiliated, never use fake accounts.
- **Profile updates:** the exact text to paste into G2, Capterra, GitHub, Crunchbase and LinkedIn so the one-line description matches everywhere.

## Review checklist (run on every draft)

- Every fact is true and checked against the brand's live site or the user.
- No invented numbers, customers, quotes or results.
- The first two sentences answer the question.
- Competitors are described fairly and accurately, with a source for any claim about them.
- Prices and limits are text, not images.
- It's about one question or one comparison, not everything.

## Shipping

If the site's code is in the working directory and the user says yes, add or edit the pages on a new branch and show the diff. Don't merge, deploy, publish, post or send anything. For each shipped fix, note the date in `aeo/fixes/shipped.md` so the rerun can compare before and after.
