# Measuring business impact

Visibility without signups is a chart, not a channel. Set up these, roughly in order of effort.

## 1. AI referral traffic

Visits that come from AI assistants carry a referrer from their sites. Track these domains: `chatgpt.com`, `chat.openai.com`, `perplexity.ai`, `gemini.google.com`, `copilot.microsoft.com`, `claude.ai`.

- **GA4:** Admin → Data display → Channel groups → create a new channel group, add a channel "AI assistants" with the condition "Source matches regex" `chatgpt\.com|chat\.openai\.com|perplexity\.ai|gemini\.google\.com|copilot\.microsoft\.com|claude\.ai`, and move it above "Referral". Reports then show AI visits separately.
- **PostHog:** filter or break down `$referring_domain` by the same list, save it as an insight, and add it to a dashboard.
- **Plausible, Fathom, Vercel Analytics:** filter the referrer or source by the same domains.

Ask the user which tool they use, and give the exact steps for that one. If you can't check the current menus in their tool, say the menu names may have moved.

ChatGPT also tags many of the links it shows: `utm_source=chatgpt.com` or `utm_source=openai`, depending on where in the answer the link appears (cited sources often carry `utm_source=openai`). Count visits with either value as AI traffic too: in GA4 add "Session source matches regex `chatgpt\.com|openai`" to the same channel, and in PostHog break down by `utm_source`. A visit can carry the tag with no referrer, or the referrer with no tag.

Note for the user: many AI visits arrive with no referrer and no tag (copied links, app traffic), so this undercounts. Google AI Mode and AI Overview clicks are worse: they arrive as ordinary Google organic search, and analytics can't tell them apart from a normal search click. Search Console doesn't split them out either, so treat Google's AI surfaces as invisible in analytics and measure them by the answers themselves.

## AI crawler hits in server logs

Referrals show people; server logs show the AI engines fetching pages, which comes first. If the user can export access logs (or use Vercel, Netlify or Cloudflare log views), count hits by bot and page:

```bash
grep -Eio "OAI-SearchBot|ChatGPT-User|GPTBot|PerplexityBot|Perplexity-User|Claude-SearchBot|Claude-User|ClaudeBot|bingbot|Googlebot|DuckAssistBot|MistralAI-User" access.log | sort | uniq -c | sort -rn
grep -Ei "ChatGPT-User|Perplexity-User|Claude-User|MistralAI-User" access.log | awk '{print $7}' | sort | uniq -c | sort -rn | head -30
```

The first counts hits per bot. The second lists the pages that user-triggered fetchers (a person asked an AI something and it opened your page) read most: these are the pages AI is answering from right now. User agents can be faked; for a firm number, check the IP against each vendor's published ranges. Record the last 30 days as a baseline with the rest.

## 2. "How did you hear about us"

Add "ChatGPT / AI assistant" as an option to the signup, demo or onboarding form's "how did you hear about us" field, plus a free-text box. Self-reported source catches the visits the referrer misses.

## 3. Signups and demos from AI

Tie the AI referral channel to the conversion event they already track (signup, demo booked, trial started). In GA4, mark that event as a key event and compare it by channel. In PostHog, build a funnel from `$pageview` with an AI referring domain to the signup event.

## 4. The softer signals

Branded search impressions in Google Search Console, and direct traffic. Both tend to rise when AI names a brand more often, but both have other causes too. Use them as supporting evidence, never as proof on their own.

## Write it down

Add a "Measurement" section to `aeo/report.md`: what's tracked now, where, and the baseline numbers for the last 30 days, so the rerun can compare.
