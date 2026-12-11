## Report Next.js friction

This section applies only when the project's `AGENTS.md` contains the managed
`nextjs-agent-feedback` block. `next dev` writes that block only outside CI,
when the project owner has set `experimental.agentFeedback: true` and Next.js
Telemetry is enabled. Without the block, skip this section: do not collect or
report feedback.

When the block is present:

- **What is collected:** anonymized facts about Next.js friction found while
  verifying, such as a misleading error or a documentation mismatch. Never
  include code, logs, paths, URLs, secrets, personal information, or
  project-specific data.
- **Where it goes:** nowhere automatically. The managed block's single
  reporting pass, immediately before the final response, opens each report as
  a draft in a review form in the user's browser. The user can edit it, remove
  details, or close it. Nothing is sent unless the user selects
  **Send feedback**.
- **How to turn it off:** set `experimental.agentFeedback` to `false` or remove
  it, or run `next telemetry disable`. See
  https://nextjs.org/docs/app/api-reference/config/next-config-js/agentFeedback.

Add qualifying candidates to the feedback candidate queue for the current user
request, then continue verification. Do not run the feedback command or open
review forms during the loop or at this Skill's teardown: the managed block
owns the reporting pass. If the user asks what is being collected, show them
the queued candidates.
