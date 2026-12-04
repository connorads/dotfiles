{{marker}}
5. Prune the confirmed set. Per path, `git worktree remove --force <path>`. If the dir survives on ignored build artifacts, move it to Trash with `trash <path>`, then run `git worktree prune`. Branch refs survive, so no commits are lost. Confirm with `df -h /` and re-list.
