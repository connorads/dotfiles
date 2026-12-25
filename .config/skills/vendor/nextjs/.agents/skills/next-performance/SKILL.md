---
name: next-performance
description: >
  Slow Next.js app: load as the first step, before measuring anything yourself.
  Use when a route or request is slow or intermittent (including monorepo apps
  the user names without saying Next.js), browser startup or navigation is
  slow, client JavaScript is heavy, or the slow side is unknown.
---

# Next.js performance

Default: diagnose. Edit only on explicit request.

## Route the bottleneck

- **Server request:** For slow or intermittent App Router requests, keep the
  current development server running. Reproduce the affected request, then use
  its local `next experimental-request-insights list --json` to find the page
  or API request and `next experimental-request-insights get <request-id> --json`
  to inspect it. `list` returns structured summaries with flags such as
  `hasOpenTelemetryActivity`. `get` returns the complete request, including any
  OpenTelemetry span categories, attributes, and events.
  If you know the URL of the running dev server, pass `--url <url>` to both
  commands to skip lockfile discovery. Otherwise, omit `--url` and let the CLI
  discover the server. The server retains up to 500 completed requests.
  If it reports that Request Insights is disabled, say so and ask before
  setting `experimental.requestInsights: true` in `next.config`. Once the user
  agrees, restart the same development command, wait until it is ready, and
  reproduce the affected request once. State that an unrecorded original
  request cannot be recovered.

- **Browser:** For slow startup or navigation, or excess client JavaScript, use
  vendored [`next-bundle-optimizer`](../next-bundle-optimizer/SKILL.md) in audit mode.
  If it is unavailable, report that and continue with the browser network and
  main-thread timing. Do not install or fetch a skill automatically.
<!-- LOCAL PATCH (connorads dotfiles): Reference vendored companion Next.js skills instead of task-time `npx skills add` installs. -->

- **Unknown:** Compare server response timing with browser network and
  main-thread timing. Follow the dominant side or report the gap.

Report the measured bottleneck, evidence, and next action.
