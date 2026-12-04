  // LOCAL PATCH (connorads dotfiles): block task-time bun install into the tracked vendor tree; fail closed when commander is absent
  if (!existsSync(commanderPackagePath)) {
    throw new Error(
      `missing watch-pr dependency 'commander' in ${nodeModulesDirectory}; task-time auto-install is disabled in dotfiles`
    );
  }
  void installKey;
  void writeFileSync;
