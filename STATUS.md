# Status

Updated 2026-12-27.

**The project is named Yet Another AI Sandbox Benchmark** (`yet-another-ai-sandbox-benchmark`). Earlier working names are dropped. Tags use the full name; resource names use the short prefix `yaasb-` because some providers cap names at 63 characters. The CLI command is `bench`.

**Only the ComputeSDK adapter has run live, on 2026-12-27.** All 11 of its providers passed `bench conform`.

## Tested against the simulator only

- Core: ledger, budget caps, reaper, statuses, record schema, statistics, resume, time limit, fast mode. All section 17 tests pass.
- Suites: startup, pause and resume, agent task 1 (Node), agent task 2 (Python and Postgres), YABS (with a stand-in script).
- Cost model, cost scenarios, and the Markdown, JSON and CSV reports.
- Bare-metal cost comparison, density steps and report.
- Commands: providers, doctor, conform, plan, run, resume, reap, report, explain, compare.

## Built, never run

- Suite: isolation (cleanup, neighbor visibility, default outbound access), and its tests

## UNVERIFIED: written from docs and SDK source, never run live

E2B, Daytona, Boat, Modal, Vercel, Cloudflare, InstaBox, Superserve, Freestyle, Isorun.

The self-hosted Firecracker runner (`pnpm metal`) is also UNVERIFIED. It was tested against a stand-in for the binary; the guest agent and boot script were tested on real disks. No real microVM has booted.

The server rental clients for Latitude.sh, OVHcloud, Hetzner and phoenixNAP are UNVERIFIED too. They were tested against mock APIs, and the SSH step against a real local SSH server. No server has been rented. DEDICAT is a stub until it has a public API.

The adapters type-check against each vendor's own SDK, except Cloudflare, which was tested against a mock of its documented HTTP API. That does not prove they work. Each `PROVIDER.md` lists what to check first.

## Not built

- Adapters for the ten Priority 2 providers, and the `reference` control over SSH
- Suites: snapshot and fork, CPU and memory, disk, network (including outbound rules), agent tasks 3 to 5, reliability soak, capabilities
- Startup from a custom image; every start uses the stock image
- Pinned Ubuntu image by digest across providers
- Separate live-registry pass and Docker variant of the agent tasks
- Comparing estimates with real invoices
- The static site

## Gaps to close before publishing anything

1. Run `bench conform` for each adapter, then `smoke`.
2. Finish `PRIOR_ART.md`: five of seven repos could not be opened, and no commit SHAs were visible.
3. Vendor YABS with `scripts/vendor-yabs.sh`.
4. Recheck fields marked `unverified` in `pricing/2026-12-25.yaml`.
5. Keep a written copy of each provider's permission. The owner said on 2026-12-25 that he has all of them.
6. Run `pnpm metal check --on latitude,ovh,hetzner,phoenixnap --live --budget 10 --bench`, which needs those providers' keys.
7. Get the project owner's review of the methodology.

## Settled by the owner on 2026-12-25

- License: the same as YABS, WTFPL version 2
- Permission: held from every provider
- Agent tasks may use the small repos written for this project
