# Building the prompt set

The prompt set decides everything after it. Most DIY audits fail here: they test the keywords the brand ranks for on Google, or questions that name the brand, and then report a visibility score that measures nothing.

## Where buyer words come from

Use the buyer's words, not the category's. Find them, in this order:

1. The user's sales call notes, demo request forms, support tickets and "how did you hear about us" answers, if they can paste some.
2. Reddit, Hacker News and forum threads where people ask for a recommendation. Search `site:reddit.com <category> recommend` and `site:news.ycombinator.com <category> alternative`, open 3 to 5 threads, and copy how people phrase the question.
3. Review sites (G2, Capterra): what reviewers say they were trying to do before they bought.
4. Competitors' "alternatives" and "vs" pages: the questions they're trying to win.

## The mix (for 24 discovery prompts)

| Type | Count | Example (invented brand: Lumen Auth) |
|---|---|---|
| best / category, in category words | 3 | "best authentication API for B2B SaaS" |
| best / category, in buyer words | 3 | "what should i use for login and SSO in my saas app" |
| persona, size, budget, country or use case | 4 | "auth for a 10 person startup that needs enterprise SSO", "auth provider under $100 a month", "auth with EU data residency" |
| alternatives to a competitor | 4 | "alternatives to Keystone" |
| competitor vs competitor | 3 | "Keystone vs Gatehouse for a next.js app" |
| price or value | 3 | "cheapest auth provider with SAML" |
| problem or how-to, where the product is one answer | 4 | "how do i add SAML SSO to a next.js app" |

For a different total, keep the same proportions, with at least 1 prompt of each type and at least 2 in category words, so the category vs buyer split means something.

Write each category prompt twice: once in the words the category uses about itself, once in the words a buyer uses. This is how Jam builds its own audits (`references/jam-data.md`): in buyer-words prompts, ban the category's product words. Not "best transactional email API" but "my password reset emails keep going to spam". If the brand shows up for one and not the other, that gap is usually the biggest finding of the audit. Aim for about half of the discovery prompts in buyer words.

## Rules

- Never name the brand in a discovery prompt. "Is Lumen good?" only measures whether the AI knows the name.
- Write like a person types: short, sometimes lowercase, sometimes with context ("we're a 12 person team on postgres").
- One question per prompt.
- Don't write "this app" or "my project" in a prompt; say "a next.js app". Agents answering "this app" go looking for a project on disk.
- Give each prompt an id and tags, in a table, so the scoring script can split results:

```markdown
| id | prompt | type | words |
|---|---|---|---|
| p01 | best authentication API for B2B SaaS | best | category |
| p02 | what should i use for login and SSO in my saas app | best | buyer |
| p03 | alternatives to Keystone | alternatives | buyer |
```

`type` is one of: best, persona, alternatives, vs, price, howto. `words` is category or buyer.

## Branded prompts (separate, not scored for visibility)

Add 5, ids b01 to b05, type `branded`:

- "what is <brand>"
- "how much does <brand> cost"
- "does <brand> support <a feature they have>"
- "<brand> vs <main competitor>"
- "is <brand> good for <their main use case>"

These are only for the accuracy check in Step 4. Keep them out of the scoreboard.

## Bad and good

| Bad | Why | Good |
|---|---|---|
| "Lumen Auth reviews" | names the brand | "is it worth paying for an auth provider or should we build our own" |
| "authentication" | a keyword, not a question | "best auth API for a b2b saas that needs SSO" |
| "top 10 identity and access management platforms for enterprises in 2026" | nobody types this | "auth that works with okta for enterprise customers" |

Deeper method, with the evidence behind each rule (job-word cohorts, capability pinning, locale, skew gates): `knowledge/method/prompt-research.md` in the openaeo repo.
