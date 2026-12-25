# Status

Updated 2026-12-25.

**The project is named Yet Another AI Sandbox Benchmark** (`yet-another-ai-sandbox-benchmark`). Earlier working names are dropped. Tags use the full name; resource names use the short prefix `yaasb-` because some providers cap names at 63 characters. The CLI command is `bench`.

**No live provider call has been made, and nothing has been spent.** There are no real results.

## Tested against the simulator only

- Core: ledger, budget caps, reaper, statuses, record schema, statistics, resume, time limit, fast mode. All section 17 tests pass.
- Suites: startup, pause and resume, agent task 1 (Node), agent task 2 (Python and Postgres), YABS (with a stand-in script).
- Cost model, cost scenarios, and the Markdown, JSON and CSV reports.
- Commands: providers, doctor, conform, plan, run, resume, reap, report, explain, compare.

## UNVERIFIED: written from docs and SDK source, never run live

E2B, Daytona, Boat, Modal, Vercel, Cloudflare, InstaBox, Superserve, Freestyle, Isorun.

They type-check against each vendor's own SDK, except Cloudflare, which was tested against a mock of its documented HTTP API. That does not prove they work. Each `PROVIDER.md` lists what to check first.

## Not built

- Adapters for the ten Priority 2 providers, and the `reference` control over SSH
- Suites: snapshot and fork, CPU and memory, disk, network, agent tasks 3 to 5, reliability soak, capabilities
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
5. Find and read the terms for Boat, InstaBox and Freestyle, and Cloudflare's self-serve terms.
6. Get the project owner's review of the methodology.

## Open questions for the owner

1. **License for the original code?** Recommended: Apache-2.0, for its patent grant, or MIT, for brevity. Until one is added the code is all rights reserved, so others cannot legally reuse it once the repo is public.
2. Can you file the written permissions from Vercel, Cloudflare and Isorun? Vendors will ask.
3. E2B and Daytona bar competitive use, and DEDICAT sells hosting. Will you ask them for permission, or accept the risk by flag?
4. Are fixture repos written for this project acceptable for the agent tasks, or do you want third-party ones?
