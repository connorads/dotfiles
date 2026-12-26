{{marker}}

Bundled personas (`agents/<file>.md`), standards
(`resources/document_standards/<name>.md`), format modules
(`resources/formats/*.md`), and this file
(`resources/execution_instructions.md`) sit in the active skill's
`references/egm/` directory. That directory is `<plugin-root>`: resolve every
`<plugin-root>/<path>` against it. Do not look for plugin-root copies under
`${CLAUDE_PLUGIN_ROOT}` or `~/.gemini/config/plugins/egm/`. Harness guides are
upstream reference documentation at
https://github.com/google/elephant-goldfish-model/tree/main/docs.
