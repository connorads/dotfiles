#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob
files=(*.ts)
echo "lint-check: matched ${#files[@]} file(s)"
for f in "${files[@]}"; do
	node --check "$f"
done
