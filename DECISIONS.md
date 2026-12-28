# Decisions

All dated 2026-12-25 unless a row says otherwise.

| Decision | Why |
|---|---|
| New repo, not a fork of `computesdk/benchmarks` | See PRIOR_ART.md |
| Use each vendor's official SDK, and count its requests | It is what customers use, and its types check our calls. Cloudflare has no outside SDK, so it uses the HTTP bridge |
| 2026-12-27: ComputeSDK added as a second way in, under `computesdk-*` names | The owner asked for it. One key and one credit balance reach 11 providers. Direct adapters stay the main ones, and the two are never merged |
| Node runs the TypeScript directly, with no build step | Fewer moving parts for people reproducing a run. Needs Node 22.18 or newer |
| The guest probe is Go, and its binaries are committed | Users need no Go toolchain. CI rebuilds them and compares checksums |
| The simulator runs real commands in local folders | The suites are proved with real git, npm, Python and Postgres. It offers no isolation |
| Agent tasks use small repos written here, not third-party ones | Departs from section 8.8. The owner approved it. The commit is still pinned |
| Missing tools are installed inside the sandbox, timed apart from the task, and included in its cost | Not every provider takes a custom image |
| Pause is `ok` if the provider kept what it documents. Memory survival is always shown apart | Boat and Vercel document disk only. Failing them for that would be unfair, and hiding it would be worse |
| One Modal core counts as two vCPUs | The SDK says it reserves physical cores. To be checked against measured size |
| Resource names start with `yaasb-`; tags carry the full project name | The full name does not fit some 63-character limits |
| Where a provider cannot list, cleanup trusts the IDs in our ledger | Cloudflare's bridge and Isorun have no names or labels |
| Live runs are refused until a provider's terms are cleared in `providers.yaml` or accepted by flag | The spec says to flag restrictions before running |
| Every provider is marked cleared | The owner said he has permission from all of them |
| `--fast` added | The owner asked for a pass of about 15 minutes without the long waits |
| Intervals need at least 5 batches | With fewer, a bootstrap looks far more certain than it is |
| YABS is not vendored, and its suite is skipped | Its files could not be downloaded in the build session. `scripts/vendor-yabs.sh` does it |
| License is WTFPL version 2 | The owner asked for the same license as YABS |
| Self-hosted Firecracker is a separate script with its own results folder | The owner asked for one. It also keeps a server's cost out of hosted budgets |
| Bare metal is compared by break-even, not by one winner | A server costs the same idle or busy, so the answer depends on how full it is |
| A server's cost per task uses its whole cost and measured task rate | Splitting the cost by theoretical capacity would flatter the server |
| Pausing a self-hosted VM frees its memory | Hosted providers stop charging for compute on pause, so this is the fair match |
| The harness runs on the server it measures | Simple to run. Reports warn that its startup times have no network delay |
| Hetzner servers come from the Server Auction | They are hourly with no setup fee. New standard servers cost at least EUR 49 to set up |
| OVHcloud servers are Public Cloud Metal Instances | They are whole servers billed by the hour. The classic dedicated range is monthly |
| A rented server counts as deleted only when the provider stops listing it | A powered-off or half-deleted server can keep billing |
| Euro prices count as 1.3 dollars for spending caps | Deliberately high, so a cap is never passed because of the exchange rate |
| The conflict-of-interest note was removed from the bare-metal reports | The owner asked. The one-line disclosure in the main README and hosted report stays, as the spec requires |
| phoenixNAP is the US server provider | The owner asked for a big US one. It is based in Phoenix, bills by the hour, and has a public API |
