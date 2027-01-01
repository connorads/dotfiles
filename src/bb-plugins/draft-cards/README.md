# Draft Cards

Destination-aware preview cards and clipboard serializers for outgoing draft and Markdown code fences in BB.

Requires BB 0.51 or later.

## Code-fence renderers

The plugin registers two independent `experimental_codeFenceRenderer` slots so each can be toggled separately in BB Settings -> Appearance -> Markdown.

- `prose-markdown` claims `markdown` and `md`. It defaults to Preview and offers Wrapped and Raw views. **Copy** writes the exact source in every view, even while streaming. **Copy for Slack** reads the source as Markdown and writes Slack `slack/texty` Quill Delta plus semantic HTML and Markdown fallback. It is available once the fence has settled with content.
- `draft-cards` claims `draft.linear`, `draft.pr`, `draft.slack`, `draft.email`, `draft.whatsapp`, `draft.linkedin` and `draft`. Defaults to a destination preview with `Preview | Raw` switching and destination-formatted copy.

## Copy selected text for Slack

Select text in a finished assistant message and choose **Copy for Slack**. Use it for drafts in blockquotes or `text` fences. BB shows an error toast if the copy fails.

- Rendered text is read as Markdown. The plugin removes one quote level when the whole selection is quoted, and keeps quotes inside a wider selection.
- Text selected inside a code block is read like a `draft.slack` body. Slack `*bold*` and Markdown `**bold**` both work, and quoted lines stay quoted.

## Supported destinations

| Fence | Optional headers above `---` | Primary copy output |
| --- | --- | --- |
| `draft.linear` | `issue` or `ticket`, `title` | Raw Markdown body |
| `draft.pr` | `repo`, `pr`, `review` or `verdict` | Raw Markdown body |
| `draft.slack` | `channel` or `to`, `thread`, `author` | Slack `slack/texty` Quill Delta + semantic HTML (`text/html`) + Markdown (`text/plain`) |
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

`server.ts` contributes one short instruction through `bb.agents.contributeInstructions()`. BB applies it when a session starts, so agents can still miss it in long threads. **Copy for Slack** covers those cases.

The instruction defers to a plugin's own draft tool for the same destination. For example, agents use `whatsapp_draft_write` when a thread has it, and a `draft.whatsapp` fence otherwise.

## Development

```zsh
pnpm test
pnpm typecheck
pnpm build
```
