Bundled personas (`agents/<file>.md`), standards
(`resources/document_standards/<name>.md`), harness guides (`docs/*.md`), and
this file (`resources/execution_instructions.md`) sit at the plugin root, two
directories above each skill's folder (`<plugin-root>/skills/<skill-name>/`).

*   **Local / relative path**: Read `../../resources/execution_instructions.md`
    (or `<plugin-root>/<path>`).
*   **Claude Code and Cowork**: Read
    `${CLAUDE_PLUGIN_ROOT}/resources/execution_instructions.md` (or
    `${CLAUDE_PLUGIN_ROOT}/<path>`).
*   **Pathless `<SKILL>` injection**: If the harness injects a skill without its
    file path, check `~/.gemini/config/plugins/egm/<path>`.
