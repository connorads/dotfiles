# `./run.sh tier-4-escape-hatch` works on a clean checkout.
require_render_tier_tools() {
  if [[ "$HF_CLI" != /* || ! -f "$HF_CLI" ]]; then
    echo "error: set HYPERFRAMES_CLI_ENTRY to the absolute path of the HF CLI to test" >&2
    echo "       (in a checkout: packages/cli/dist/cli.js after 'bun run --filter @hyperframes/cli build')" >&2
    return 2
  fi
