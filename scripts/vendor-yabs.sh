#!/usr/bin/env bash
# Stores one reviewed version of YABS with its checksum. The script is never piped into a shell.
set -euo pipefail
sha=${1:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Usage: vendor-yabs.sh <full 40-character commit SHA>' >&2; exit 1; }
cd "$(dirname "$0")/../fixtures/yabs"
base=https://raw.githubusercontent.com/masonr/yet-another-bench-script/$sha
curl -fsSL "$base/yabs.sh" -o yabs.sh
curl -fsSL "$base/LICENSE" -o LICENSE
printf '{ "commit": "%s", "sha256": "%s" }\n' "$sha" "$(sha256sum yabs.sh | cut -d' ' -f1)" > LOCK.json
cat LOCK.json
echo 'Now read yabs.sh, check that its README still documents -n, -w, -g, -i and -r, and commit the three files.'
