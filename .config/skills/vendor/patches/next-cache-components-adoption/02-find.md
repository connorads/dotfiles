   Installing `next-dev-loop` adds that skill's instructions to the project's agent configuration and doesn't change application code. It also needs the `agent-browser` CLI, which it installs globally with npm when missing, so mention both when you ask. Install it only when one of these holds:
   - A user is present and agreed when you asked. Ask once, briefly, saying it's for runtime verification.
   - The run's instructions or policy allow installing tooling, as is common for CI, dashboard, or sandbox runs.

   Otherwise, don't install it. Use option 2 below if a browser tool is already installed, or option 3 if none is, and in your final report say why `next-dev-loop` wasn't used and what that path can't verify. Also skip it for a technical blocker: no network, no npm, a read-only filesystem, a stated no-new-deps policy, or a webpack-only dev script.
