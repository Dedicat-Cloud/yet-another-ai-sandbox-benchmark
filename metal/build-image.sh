#!/usr/bin/env bash
# Builds the read-only root disk and the empty per-VM disk. Needs root, Docker and e2fsprogs.
# Usage: build-image.sh <output dir> <scratch GiB> [existing docker image]
set -euo pipefail
out=${1:?output dir}; scratch_gib=${2:?scratch GiB}; image=${3:-}
here=$(cd "$(dirname "$0")" && pwd)
arch=$(uname -m); case $arch in x86_64) goarch=amd64 ;; aarch64) goarch=arm64 ;; *) echo "unsupported: $arch" >&2; exit 1 ;; esac
[ "$(id -u)" = 0 ] || { echo 'Run as root' >&2; exit 1; }
mkdir -p "$out"
tmp=$(mktemp -d "$out/build.XXXXXX")
cid=
cleanup() { [ -z "$cid" ] || docker rm -f "$cid" >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT

digest=null
if [ -z "$image" ]; then
  image=yaasb-guest
  docker pull -q ubuntu:24.04 >/dev/null
  base=$(docker inspect -f '{{index .RepoDigests 0}}' ubuntu:24.04)
  digest="\"$base\""
  docker build -q --build-arg "BASE=$base" -t "$image" "$here/image" >/dev/null
fi
cid=$(docker create "$image" true)
mkdir "$tmp/root"
docker export "$cid" | tar -x --numeric-owner -C "$tmp/root"
mkdir -p "$tmp/root/work" "$tmp/root/mnt"
install -m 755 "$here/../probe/dist/probe-linux-$goarch" "$tmp/root/usr/sbin/yaasb-agent"
install -m 755 "$here/image/yaasb-init" "$tmp/root/usr/sbin/yaasb-init"
[ -e "$tmp/root/sbin" ] || ln -s usr/sbin "$tmp/root/sbin"

size_mib=$(( $(du -sm "$tmp/root" | cut -f1) * 115 / 100 + 200 ))
truncate -s "${size_mib}M" "$tmp/rootfs.ext4"
mkfs.ext4 -q -F -m 0 -d "$tmp/root" "$tmp/rootfs.ext4"
truncate -s "${scratch_gib}G" "$tmp/scratch.ext4"
mkfs.ext4 -q -F -m 0 -E lazy_itable_init=0,lazy_journal_init=0 -J size=64 "$tmp/scratch.ext4"
# Written before the disks move into place, so a half-finished build is never used.
printf '{ "base": %s, "rootfs_sha256": "%s", "scratch_gib": %s, "built": "%s" }\n' \
  "$digest" "$(sha256sum "$tmp/rootfs.ext4" | cut -d' ' -f1)" "$scratch_gib" "$(date -u +%FT%TZ)" > "$tmp/image.json"
mv "$tmp/rootfs.ext4" "$tmp/scratch.ext4" "$tmp/image.json" "$out/"
cat "$out/image.json"
