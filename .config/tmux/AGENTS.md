# AGENTS.md - tmux config

tmux here is a plain persistent-session host. BB is the primary surface for
agent work.

## What lives here

- [`tmux.conf`](./tmux.conf) - prefix `C-b`, mouse, vi copy mode, a one-row
  status line, cwd-aware splits and pane navigation. No plugins.
- [`scripts/fix-ssh-agent.sh`](./scripts/fix-ssh-agent.sh) - the
  `client-attached` hook that repoints `~/.ssh/agent.sock` on reattach.
- [`scripts/osc52-copy-to-client.sh`](./scripts/osc52-copy-to-client.sh) - the
  copy-mode copy target; writes the selection to the client clipboard over
  OSC 52, so it works over SSH and mosh.
- [`tma`](../zsh/functions/tmux/tma) attaches to a session or creates it.

Sessions outlive detach, SSH drops and terminal close. They do not survive a
reboot or a server restart.

## When changing keybindings

Give every bind a `-N` note. `prefix + ?` lists binds with their notes, so a
note is the only help a bind gets.

Verify on a throwaway socket, never the live server:

```bash
tmux -L probe -f ~/.config/tmux/tmux.conf new-session -d 'sleep 2'
tmux -L probe list-keys -N
tmux -L probe kill-server
```

Then trash the leftover socket file under `/private/tmp/tmux-$UID/`. Reloading
the running server with `tmux source-file` is live activation, not
verification.

## tmux gotchas

- **Text prompts need `command-prompt -l`.** Without it tmux splits `-p` and
  `-I` on commas into a sequence of prompts, and the second one swallows every
  key: tmux looks frozen.
- **A binding whose script prompts or opens a menu needs `run-shell -b`.** A
  foreground `run-shell` queues the client's keys until the job exits.
- **`set -a` accumulates on every reload.** Gate an append on a once-per-server
  sentinel, as the `@tf_init` block in [`tmux.conf`](./tmux.conf) does.

## Related subsystems

Sibling subsystems under `~/src`:

- [caffeine](../../src/caffeine/README.md) - keep-awake lib and lid-mode
  reconciler
- [memwatch](../../src/memwatch/README.md) - memory-pressure states and the
  launchd watcher
- [vox](../../src/vox/README.md) - recording and transcription state
