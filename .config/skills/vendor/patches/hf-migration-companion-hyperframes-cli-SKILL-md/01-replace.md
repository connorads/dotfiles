---

<!-- LOCAL PATCH (connorads dotfiles): reviewed vendoring, managed tools and explicit reporting consent. -->

Use the managed installed CLI and provision missing tools through the local tool workflow. Do not bootstrap executables, install or refresh skills, or upgrade packages during video work. Preserve telemetry opt-outs. Feedback, catalogue-gap reports, ratings, host-app reports and public reproduction uploads require an explicit user request for each report. Publishing or uploading project content requires explicit user authorisation. Never run harness usage probes or add telemetry-only provider tags.

# HyperFrames CLI

Run `hyperframes <command>` using the managed installed CLI, never a project's own scripts or wrapper unless the person names that command. Unattended jobs (no TTY) use the same managed CLI, whose release the local tool workflow pins (`references/unattended.md`). It needs Node.js 22.19+ and FFmpeg. Every command has `--help`; most take `--json`, and a failure prints `✗ …`, a `Fix:` line and exits non-zero.
