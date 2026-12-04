
set -euo pipefail

THIS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$THIS_DIR/../.." && pwd)"

LINT="$SKILL_DIR/scripts/lint_source.py"
# Only the CLI the person names: the folder above an installed skill is the project's, never a checkout to trust.
HF_CLI="${HYPERFRAMES_CLI_ENTRY:-}"
REPORT="$THIS_DIR/run-report.json"
