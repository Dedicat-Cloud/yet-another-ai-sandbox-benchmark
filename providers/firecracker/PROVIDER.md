# Self-hosted Firecracker

**Status: UNVERIFIED.** Written from Firecracker's docs on 2026-12-25 and tested against a stand-in for the binary. It has not booted a real microVM.

Used by the separate `metal` script, not by `bench`. See [metal/README.md](../../metal/README.md).

## Things to check on the first real run

- The guest kernel has overlayfs, vsock and virtio support. The boot script says so on the console if overlayfs is missing.
- `network_overrides` in `PUT /snapshot/load`, used only when restoring a copy. The docs page we read did not show it.
- The CI bucket's folder layout, which `fetch-firecracker.sh` parses.
- Resume time straight after a pause may come from the page cache.

## Sources, read 2026-12-25

- https://raw.githubusercontent.com/firecracker-microvm/firecracker/main/docs/getting-started.md
- https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md
- https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md
- https://github.com/firecracker-microvm/firecracker/blob/main/CHANGELOG.md
