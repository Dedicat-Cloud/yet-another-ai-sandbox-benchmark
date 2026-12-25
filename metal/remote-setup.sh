#!/usr/bin/env bash
# Runs on a freshly rented Ubuntu server, as root, from the benchmark folder.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
NODE=v22.24.0
# A new server may still be running its first updates.
for _ in $(seq 60); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || break; sleep 5; done
apt-get update -qq
apt-get install -y -qq --no-install-recommends docker.io iproute2 iptables e2fsprogs curl ca-certificates git xz-utils psmisc >/dev/null
systemctl start docker
modprobe kvm_intel 2>/dev/null || modprobe kvm_amd 2>/dev/null || true
case $(uname -m) in x86_64) a=x64 ;; aarch64) a=arm64 ;; esac
t=node-$NODE-linux-$a.tar.xz
cd /tmp
curl -fsSLO "https://nodejs.org/dist/$NODE/$t"
curl -fsSL "https://nodejs.org/dist/$NODE/SHASUMS256.txt" | grep " $t\$" | sha256sum -c -
tar -xJf "$t" -C /usr/local --strip-components=1
npm install -g --silent pnpm@10.28.0
cd - >/dev/null
pnpm install --frozen-lockfile --silent
