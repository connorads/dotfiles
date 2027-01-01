# The commit hook checks edited files only, without a stash

Several agent sessions commit to this work-tree at once, through one index. The
pre-commit hook therefore follows four rules:

- It checks and never fixes. `dhk fix <paths>` applies fixes.
- It sets `stash = "none"`, so files stay on disk while it runs.
- It typechecks and tests a BB plugin only when that plugin has staged files.
- It stops after 180 seconds, and each TypeScript suite after 120. The limits
  catch hangs. The slowest plugin suite takes 24s alone and 94s on a loaded
  machine, so a tighter limit would reject sound commits.

`dotfiles commit` queues, so two hooks never run together.

## Context

hk's stash takes every unstaged edit off disk for the length of the hook. In a
shared work-tree those edits belong to other sessions. Tests in scratch
repositories with hk 2.16.0 gave these results:

- A hook killed with SIGKILL left the edits off disk, and the next commit did not
  put them back.
- SIGTERM during the stash itself left them off disk with no stash ref. Only
  hk's patch backup held them.
- A file edited while the hook ran made the restore fail.
- With no stash and a fixer, hk committed hunks that were deliberately unstaged.

Checking a plugin's dependants cost minutes. Removing one plugin edits the shared
lockfile, which selected all 46 plugins and took 6m56s. Of 91 lockfile commits
examined, 86 affected at most two plugins. No commit in the history examined
records a break that the wider check caught.

## Alternatives considered

- **Keep the stash and shorten the hook.** A shorter window still loses edits when
  the hook is killed inside it.
- **Check out the index to a separate directory and run there.** It gives exact
  staged content, but the TypeScript gates need `node_modules`, and package links
  inside it resolve to the live tree.
- **Work out affected plugins from the lockfile.** It needs a parser for pnpm's
  format, and wide changes would still take minutes inside the hook.
- **Cache results by input.** A Turborepo trial reported a pass for a plugin that
  an undeclared import had broken.
- **Run the wider checks in the background and alert.** It adds a scheduler, state
  and an alert route for a break that has not been observed.

## Consequences

- Checks read files as they are on disk. An unfinished edit in the same plugin can
  fail a commit, and a partly staged file is checked with its unstaged hunks.
- A shared change can break a plugin without failing the commit.
  [The plugin guide](../../src/bb-plugins/AGENTS.md) says which checks to run, and
  `pnpm build:chip` runs them before it rebuilds chip's dependants.
- Revisit this if breaks from shared changes start to land.
