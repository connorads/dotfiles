# Skills

A collection of authored, shareable [agent skills](https://agentskills.io) - each a
`SKILL.md` (plus optional `references/`, `scripts/`, `assets/`) that an AI coding agent
loads to pick up a focused capability or set of conventions.

Install any of them with the [`skills`](https://agentskills.io) CLI:

| Skill | What it's for | Install |
|-------|---------------|---------|
| `architecture` | Language-agnostic software design | `pnpm dlx skills add connorads/dotfiles -s architecture` |
| `refactoring` | Legacy rescue and incremental migration | `pnpm dlx skills add connorads/dotfiles -s refactoring` |
| `design-forking` | Divergent design alternatives before committing | `pnpm dlx skills add connorads/dotfiles -s design-forking` |
| `game-design` | Invent and improve distinctive game experiences | `pnpm dlx skills add connorads/dotfiles -s game-design` |
| `game-playtesting` | Verify game journeys and reproduce gameplay defects | `pnpm dlx skills add connorads/dotfiles -s game-playtesting` |
| `typescript` | Idiomatic, type-safe TypeScript | `pnpm dlx skills add connorads/dotfiles -s typescript` |
| `testing` | Test strategy, TDD, test design | `pnpm dlx skills add connorads/dotfiles -s testing` |
| `verification` | Falsifiable local verification, wire emulators, anti-theatre checks, repo `verify` skills | `pnpm dlx skills add connorads/dotfiles -s verification` |
| `formal-verification` | Model checking and proofs (TLA+, Lean, Dafny, Kani) without vacuous passes | `pnpm dlx skills add connorads/dotfiles -s formal-verification` |
| `test-coverage` | Coverage audits and enforcement | `pnpm dlx skills add connorads/dotfiles -s test-coverage` |
| `ci-perf` | Diagnose and speed up CI pipelines, test suites, builds and runner spend | `pnpm dlx skills add connorads/dotfiles -s ci-perf` |
| `mechanical-enforcement` | Linter/type rules that kill bug classes | `pnpm dlx skills add connorads/dotfiles -s mechanical-enforcement` |
| `supply-chain-hardening` | Dependency supply-chain gates, triggers, scanning, exceptions | `pnpm dlx skills add connorads/dotfiles -s supply-chain-hardening` |
| `hk` | Set up `hk` git hooks | `pnpm dlx skills add connorads/dotfiles -s hk` |
| `agent-readiness` | Audit a repo for agent readiness with a gated, Factory-comparable score | `pnpm dlx skills add connorads/dotfiles -s agent-readiness` |
| `cloudflare-workers-deployments` | Deploy and protect Cloudflare Workers with Workers Builds and Access | `pnpm dlx skills add connorads/dotfiles -s cloudflare-workers-deployments` |
| `cloudflare-mcp` | Build, migrate, secure and test remote MCP servers on Cloudflare Workers | `pnpm dlx skills add connorads/dotfiles -s cloudflare-mcp` |
| `accessibility` | Screen-reader-first a11y (WCAG 2.2 AA) | `pnpm dlx skills add connorads/dotfiles -s accessibility` |
| `holistic-ux` | UX via systems thinking and service design | `pnpm dlx skills add connorads/dotfiles -s holistic-ux` |
| `ui-design` | Build application screens and complete task flows | `pnpm dlx skills add connorads/dotfiles -s ui-design` |
| `ui-hill-climb` | Improve a running app over bounded, independently reviewed rounds | `pnpm dlx skills add connorads/dotfiles -s ui-hill-climb` |
| `audio-eval` | Calibrated local DSP + specialist neural audio defect gates and blind listening galleries for video workflows | `pnpm dlx skills add connorads/dotfiles -s audio-eval` |
| `homebrew-cask-authoring` | Author and submit Homebrew Casks | `pnpm dlx skills add connorads/dotfiles -s homebrew-cask-authoring` |
| `utm` | Drive UTM virtual machines on macOS | `pnpm dlx skills add connorads/dotfiles -s utm` |
| `colab-cli` | Run headless Google Colab CPU/GPU/TPU jobs, detached runs, and tunnels | `pnpm dlx skills add connorads/dotfiles -s colab-cli` |
| `writing-skills` | Author, review, and eval agent skills test-first | `pnpm dlx skills add connorads/dotfiles -s writing-skills` |

Add `-g` to install globally (every project), or `-l` to list. These skills are part of
my [dotfiles](https://github.com/connorads/dotfiles).
