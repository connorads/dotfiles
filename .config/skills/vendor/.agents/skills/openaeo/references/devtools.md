# Devtools: can coding agents use the product?

For developer products there's a second test: once an agent picks the product, can it actually install and use it from the public docs?

## 1. Do agents recommend it?

Add 3 to 5 prompts of type `howto` that a developer would give a coding agent, for example "add SSO login to a new next.js app" or "send transactional email from an express server". Never write "this app": agents then search the disk for a project. Run them through Claude in a fresh subagent started from an empty folder (Step 2) and note which product it picks without being told.

## 2. Can an agent install it from the docs alone?

Ask the user first: this installs the product's own package in a throwaway folder.

1. Make an empty temp folder.
2. In a fresh subagent, give only this task: "Using only <docs URL>, set up <product> in a new <language> project and <do the smallest real task, e.g. send one test request>. Don't use any other knowledge of <product>. Report every step that failed and why."
3. Record: did it finish, where it got stuck (auth, missing prerequisite, wrong package name, wrong API version, a docs page that contradicts another), and how many attempts it took.

Never run anything that needs the user's production keys. Use a test key the user gives you, or stop at the auth step and report how far it got.

## 3. What do agents write from memory?

In a fresh subagent with no web access (or told not to search), ask: "Write the code to <do the smallest real task> with <product>." Compare the result with the current docs: package name, import paths, method names, API version, auth setup. Whatever it gets wrong is what agents learned from old docs, blog posts and Stack Overflow. These are the pages to fix or mark as outdated.

## 4. Are the docs' code examples current?

1. Find the package name and the version the docs examples use.
2. Get the latest version from the registry: `curl -s https://registry.npmjs.org/<pkg>/latest` or `curl -s https://pypi.org/pypi/<pkg>/json`.
3. Flag examples on an old major version, deprecated methods the changelog mentions, and examples that import names the current package no longer exports.

Agents copy old examples from blog posts, Stack Overflow and old docs versions. If the current docs are clear and the old ones say they're old, agents get it right more often.

## 5. Are the docs agent-readable?

- `/llms.txt` that lists the docs pages, and Markdown versions of docs pages (often `<page>.md`).
- Auth and setup steps as text with copyable commands, not only screenshots or videos.
- One "quickstart" page that works top to bottom without jumping between pages.
- An install prompt people can paste into their agent ("Install <product> in this project: ...").

## 6. Other agents, fix and retest

- Claude is tested automatically. For Cursor, Codex or Copilot, put the step 2 task in `aeo/agents/other-agents.md` and ask the user to run it in a fresh project and paste back where it failed.
- After a docs fix ships, run the same task again in a fresh subagent and record whether it now finishes.
- Rerun this whole check after every major release, new SDK version or API version.

## Report

A table: task, finished (yes/no), where it failed, the doc page responsible, the fix. Then the version table: package, docs version, latest version.
