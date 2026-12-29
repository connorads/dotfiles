# Draft Cards

Destination-aware preview cards and clipboard serializers for outgoing draft and Markdown code fences in BB.

## Code-fence renderers

The plugin registers two independent `experimental_codeFenceRenderer` slots so each can be toggled separately in BB Settings -> Appearance -> Markdown.

- `prose-markdown` claims `markdown` and `md`. Defaults to rendered preview with `Preview | Wrapped | Raw` switching and raw Markdown copy.
- `draft-cards` claims `draft.linear`, `draft.pr`, `draft.slack`, `draft.email`, `draft.whatsapp`, `draft.linkedin` and `draft`. Defaults to a destination preview with `Preview | Raw` switching and destination-formatted copy.

## Supported destinations

| Fence | Optional headers above `---` | Primary copy output |
| --- | --- | --- |
| `draft.linear` | `issue` or `ticket`, `title` | Raw Markdown body |
| `draft.pr` | `repo`, `pr`, `review` or `verdict` | Raw Markdown body |
| `draft.slack` | `channel` or `to`, `thread`, `author` | Slack `mrkdwn` (`text/plain`) + semantic HTML (`text/html`) |
| `draft.email` | `to`, `cc`, `bcc`, `subject` | Clean plain text + semantic HTML, plus per-field copy |
| `draft.whatsapp` | `chat` or `to` | Normalized WhatsApp text (`*bold*`, `_italic_`, `~strike~`) |
| `draft.linkedin` | `audience` or `topic` | Plain post text with ~210-char fold marker and 3,000-char counter |
| `draft` | Any `key: value` metadata | Raw Markdown body |

## Examples

````markdown
```draft.email
To: billing@example.com
Cc: ops@example.org
Subject: Updated Q2 invoice
---
Hi team,

Please review the **updated invoice** in [the billing portal](https://example.com/billing).
```
````

````markdown
```draft.slack
channel: #platform-ops
thread: true
author: Samira Patel
---
Rollout **complete** for @jordan in #releases — [runbook](https://example.com/runbook).
```
````

````markdown
```draft.linear
issue: ENG-204
title: Add retry cap to webhook worker
---
Looping in @alex with the updated backoff table.
```
````

## Agent instruction

`server.ts` contributes one short instruction through `bb.agents.contributeInstructions()` so agents wrap outgoing message drafts in the supported `draft.*` fences automatically.

## Development

```zsh
pnpm test
pnpm typecheck
pnpm build
```
