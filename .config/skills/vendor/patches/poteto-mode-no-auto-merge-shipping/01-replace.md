{{marker}}
4. **Stop at verified and green; hand back to the user to merge.** Never run `gh pr merge`, `origin pr merge`, or arm `--auto` autonomously. Report the contiguous verified run, its ceiling, each PR's checks and base branch, and hand back so the user can merge. Only retarget or rebase upstack PRs after the user merges and asks for the follow-up.
