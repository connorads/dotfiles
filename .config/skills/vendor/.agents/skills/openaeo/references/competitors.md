# Why competitors win

Five checks. Save notes as you go; the fix list in Step 8 is built from them.

## 1. The pages AI cites

From `results.json`:

1. List the 10 domains cited most across all discovery answers. These dominate citations in the category.
2. Save every cited URL with the answers that cite it (it's already in `results.json`; keep it).
3. Sort the cited pages into types: the brand's own pages, competitors' own pages, lists and reviews ("best X tools"), comparisons, forums (Reddit, Hacker News, Stack Overflow), videos (YouTube), docs and GitHub, news.

## 2. Why AI trusts their pages over yours

For each prompt the brand loses (a competitor recommended, the brand not, or named lower):

1. Open the competitor's own page that the answer cited.
2. Open the brand's closest equivalent page. If there isn't one, write that down; it's usually the finding.
3. Compare them on what an answer engine can use:
   - Does the first paragraph answer the question directly?
   - Is it specific to this buyer (team size, stack, use case) or generic?
   - Are prices, limits and feature details written out as text?
   - Is there a comparison table with real numbers?
   - Does it say who it's not for, or where a competitor is better?
   - Is it dated, and is the date honest?
   - Is it a page about exactly this question, or a homepage trying to cover everything?
4. Write one line per prompt: "Keystone wins p07 because its 'auth for next.js' page answers the question in the first line and lists pricing; we only have a general homepage."

## 3. What ranks on Google for the same questions

Google AI Overviews and AI Mode start from Google's results, and ChatGPT's searches often pull the same pages. For the 10 most commercial prompts (alternatives, vs, price, best), use your web search tool with the prompt text and note the top results. Your search tool isn't Google; say so, and if the user can, have them check 2 or 3 of these on google.com. Pages that rank on Google and also appear in AI answers are the highest-value places to be.

## 4. Lists, threads and videos that leave the brand out

1. Open the 5 most-cited third-party pages (lists, reviews, comparisons, Reddit threads, YouTube videos). For each, note which brands it names, where the user's brand sits or that it's missing, and any fact about the brand that's wrong or out of date.
2. Search for more of them, even if no answer cited them yet: `best <category>`, `<competitor> alternatives`, `<competitor> vs`, `site:reddit.com <category>`, `site:youtube.com <category> review`. List pages that name 2 or more competitors but not the brand. This is the mention gap that backlink tools would show you.
3. For each page that names competitors and not the brand, record the author or publisher and whether there's a contact, an "update request" form or a comment section. This is the outreach list for Step 9.

## 5. The brand's profiles on the sites AI leans on

Check G2, Capterra, GitHub, Crunchbase, LinkedIn, Wikipedia or Wikidata, Product Hunt and the package registry (npm, PyPI) for devtools. Some of these (often G2 and Capterra) block automated fetches: use your web search tool's excerpt of the page, or ask the user to open it and paste the description. For each:

- Copy the one-line description. Put them side by side. If they describe the brand differently (different category, different audience), models can blend it with another company or describe it vaguely.
- Flag outdated prices, plans, features, integrations, logos and company facts.
- Note profiles that don't exist yet where competitors have one.

Output a table: site, description today, what's wrong or missing, the fix.
