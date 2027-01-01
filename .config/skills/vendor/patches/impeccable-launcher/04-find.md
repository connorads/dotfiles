if [ -z "$probing" ]; then
  if [ -f "$skill_dir/../../.codex-plugin/plugin.json" ] || [ -f "$skill_dir/../../plugin.json" ]; then
    openai_plugin_root="$skill_dir/../.."
  fi
fi
