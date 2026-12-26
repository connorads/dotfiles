{{marker}}

This is a catalogue skill with its runtime bundled in `references/egm/`.
Resolve all `agents/` and `resources/` paths against that directory, using
absolute paths for delegated reads. Resolve skill-local `references/` paths
against this skill directory. Upstream text also writes bundled paths as
`../../resources/<path>`, `../../agents/<path>`, `<plugin-root>/<path>`,
`${CLAUDE_PLUGIN_ROOT}/<path>` or `~/.gemini/config/plugins/egm/<path>`: read
the same file under `references/egm/` (`references/egm/resources/<path>`,
`references/egm/agents/<path>`) and do not probe the originals. In a format
module, `skills/egm-draft/references/design_doc.md` means
`references/design_doc.md` in the installed `egm-draft` skill, and the
`docs/harnesses.md` Artifact Directory rule is the reports rule below.
Find companion EGM skills through the installed skill inventory; read their SKILL.md files in the main context when invoked.
Do not install a plugin or assume registered reviewer types.

Use native fresh-context subagents. Inspect the actual tool schema; set
`fork_turns: "none"` or `fork_context: false` when available. Pass only the
persona, target, standards and selected reading list. Require completed reads
and actual reviewer results. If fresh contexts cannot be established, stop
Goldfish review and report the missing capability. Dispatch reviewers directly
when nesting is unavailable. Host concurrency limits always apply.

Use structured questions only when available and permitted in the current mode;
otherwise ask in chat and wait. Follow explicit user delegation and preferences
over workflow defaults. Keep reports in the working directory, or resolve an
`EGM artifact directory: <path>` instruction against it. If an instructions
file sets a path outside the working directory, ask before writing there. Never
write reports inside `openspec/`; ask for another directory. Link deliverables
with absolute Markdown paths. Bundled personas describe read-only reviewers;
these instructions do not enforce tool or filesystem restrictions.

Before `openspec new change` or the first write under `openspec/`, show the
selected format, the change slug and the files to be written, then wait for the
user's approval. Never install or update the OpenSpec CLI. If it is missing, say
so and offer `classic`; give any install hint as `pnpm add -g`, not
`npm install -g`. Before an input preflight reads a linked file outside the
working directory, ask the user whether to include it.

Upstream harness notes are reference documentation at
https://github.com/google/elephant-goldfish-model/blob/main/docs/harnesses.md.
