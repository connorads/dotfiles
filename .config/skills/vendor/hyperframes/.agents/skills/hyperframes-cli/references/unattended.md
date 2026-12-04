# Unattended runs

<!-- LOCAL PATCH (connorads dotfiles): Preserve managed tools, reviewed skill maintenance, scoped credentials and explicit telemetry/publication consent. -->

Scripts, CI and scheduled jobs call the CLI with no TTY. Nothing prompts there: the CLI exits 2 and names the flag (`--yes`) instead of asking.

## Pin the release

- Run the managed installed `hyperframes` CLI. The local tool workflow pins its release, so a job never fetches or installs a CLI at run time and never floats to the latest release.
- Do not run a project's `npm run` scripts, install the CLI into the project, or use a release the project's files name, unless the person asks for that command by name. A project from someone else is never run through its own scripts, pins, `.npmrc` or `node_modules`.
- Release changes go through the reviewed local update workflow, never through a job or a video task.

## Verify the output before anything consumes it

Nobody watches an unattended render, so check it the way the loop's step 5 does before it ships downstream: `ffprobe` the file and confirm the dimensions match the project's `data-width`/`data-height` and the duration matches the root `data-duration`.
