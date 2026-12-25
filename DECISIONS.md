# Decisions

All dated 2026-12-25.

| Decision | Why |
|---|---|
| New repo, not a fork of `computesdk/benchmarks` | See PRIOR_ART.md |
| Use each vendor's official SDK, and count its requests | It is what customers use, and its types check our calls. Cloudflare has no outside SDK, so it uses the HTTP bridge |
| Node runs the TypeScript directly, with no build step | Fewer moving parts for people reproducing a run. Needs Node 22.18 or newer |
| The guest probe is Go, and its binaries are committed | Users need no Go toolchain. CI rebuilds them and compares checksums |
| The simulator runs real commands in local folders | The suites are proved with real git, npm, Python and Postgres. It offers no isolation |
| Agent tasks use small repos written here, not third-party ones | Departs from section 8.8. GitHub access was limited to this repo, and it removes license questions. The commit is still pinned |
| Missing tools are installed inside the sandbox, timed apart from the task, and included in its cost | Not every provider takes a custom image |
| Pause is `ok` if the provider kept what it documents. Memory survival is always shown apart | Boat and Vercel document disk only. Failing them for that would be unfair, and hiding it would be worse |
| One Modal core counts as two vCPUs | The SDK says it reserves physical cores. To be checked against measured size |
| Resource names start with `yaasb-`; tags carry the full project name | The full name does not fit some 63-character limits |
| Where a provider cannot list, cleanup trusts the IDs in our ledger | Cloudflare's bridge and Isorun have no names or labels |
| Live runs are refused until a provider's terms are cleared in `providers.yaml` or accepted by flag | The spec says to flag restrictions before running |
| Vercel, Cloudflare and Isorun are marked cleared | The owner said he has their permission |
| `--fast` added | The owner asked for a pass of about 15 minutes without the long waits |
| Intervals need at least 5 batches | With fewer, a bootstrap looks far more certain than it is |
| YABS is not vendored, and its suite is skipped | Its files could not be downloaded in the build session. `scripts/vendor-yabs.sh` does it |
