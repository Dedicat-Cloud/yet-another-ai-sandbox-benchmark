#!/usr/bin/env bash
# Downloads one pinned Firecracker release and a guest kernel from Firecracker's own CI bucket, as its
# getting-started guide does. Checksums are recorded on first use and enforced afterwards.
# Usage: fetch-firecracker.sh <output dir> <version, e.g. v1.18.0>
set -euo pipefail
out=${1:?output dir}; ver=${2:?version}
[[ $ver =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Bad version: $ver" >&2; exit 1; }
arch=$(uname -m); mkdir -p "$out"; cd "$out"
lock=firecracker.lock; touch $lock
verify() { # name file
  local sum want; sum=$(sha256sum "$2" | cut -d' ' -f1); want=$(awk -v n="$1" '$1==n{print $2}' $lock)
  if [ -z "$want" ]; then echo "$1 $sum" >> $lock; echo "recorded $1 $sum"
  elif [ "$want" != "$sum" ]; then echo "CHECKSUM CHANGED for $1: expected $want, got $sum" >&2; exit 1; fi
}
if [ ! -x "firecracker-$ver" ]; then
  tgz=firecracker-$ver-$arch.tgz; url=https://github.com/firecracker-microvm/firecracker/releases/download/$ver/$tgz
  curl -fsSL "$url" -o "$tgz"
  # The release may publish its own checksum next to the archive.
  if curl -fsSL "$url.sha256.txt" -o "$tgz.sha256.txt" 2>/dev/null; then sha256sum -c "$tgz.sha256.txt" >&2; fi
  verify "$tgz" "$tgz"
  tar -xzf "$tgz"; install -m 755 "release-$ver-$arch/firecracker-$ver-$arch" "firecracker-$ver"
  rm -rf "release-$ver-$arch" "$tgz" "$tgz.sha256.txt"
fi
if [ ! -f vmlinux ]; then
  s3=https://s3.amazonaws.com/spec.ccfc.min
  prefix=$(curl -fsSL "$s3/?prefix=firecracker-ci/&delimiter=/" | grep -oP '(?<=<Prefix>)firecracker-ci/[0-9]{8}[^<]*/(?=</Prefix>)' | sort | tail -1)
  key=$(curl -fsSL "$s3/?prefix=${prefix}$arch/vmlinux-" | grep -oP "(?<=<Key>)${prefix}$arch/vmlinux-[0-9]+\.[0-9]+\.[0-9]+(?=</Key>)" | sort -V | tail -1)
  [ -n "$key" ] || { echo 'No guest kernel found in the CI bucket. Pass your own with --kernel.' >&2; exit 1; }
  curl -fsSL "$s3/$key" -o vmlinux.tmp
  verify "$key" vmlinux.tmp; mv vmlinux.tmp vmlinux; echo "$key" > vmlinux.source
fi
ln -sfn "firecracker-$ver" firecracker
cat $lock
