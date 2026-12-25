#!/usr/bin/env bash
# Rebuilds the guest probe. The build is reproducible: the same Go version gives the same bytes.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
for arch in amd64 arm64; do
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch GOFLAGS=-buildvcs=false go build -trimpath -ldflags='-s -w -buildid=' -o "dist/probe-linux-$arch" .
done
(cd dist && sha256sum probe-linux-* > SHA256SUMS)
cat dist/SHA256SUMS
