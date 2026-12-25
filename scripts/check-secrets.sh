#!/usr/bin/env bash
# Fails if a tracked or staged file looks like it holds a credential. Test fixtures use obvious fakes.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
pattern='(AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{24,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[A-Za-z0-9-]{10,}|(e2b|dtn|ibk|ss_live|isorun_live|vcp)_[A-Za-z0-9]{24,})'
if git grep -nIE --cached -e "$pattern" -- ':!scripts/check-secrets.sh' ':!pnpm-lock.yaml' | grep -v '0123456789abcdef'; then
  echo 'Possible secret found.' >&2
  exit 1
fi
echo 'No secrets found.'
