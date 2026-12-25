# Prior art

Reviewed 2026-12-25. **No code was copied from any repo below.** Everything in this repo is original unless a file says otherwise.

## Review status: incomplete

The build session could only read public GitHub pages through a rate-limited fetcher, and five repos could not be opened. Those rows say NOT REVIEWED. Commit SHAs were not visible for the two that were read. **Someone must finish this table before publication.**

| Repo | Reviewed | Commit SHA | License | What we took |
|---|---|---|---|---|
| [computesdk/benchmarks](https://github.com/computesdk/benchmarks) | README only, from a copy cached 2026-10-31 | not visible (page showed 1,443 commits on `master`) | MIT, per README and LICENSE | Ideas: time-to-first-command as the startup metric, committed JSON results, a dated price file, interleaved scheduled runs. No code |
| [masonr/yet-another-bench-script](https://github.com/masonr/yet-another-bench-script) | README only, from a copy cached 2026-10-27 | not visible (193 commits on `master`) | WTFPL v2 | Flag names (`-j`, `-w`, `-g`, `-i`, `-f`, `-r`, `-n`). The script is **not** vendored yet; see `fixtures/yabs/README.md` |
| [sandboxrouting/sandbox-bench](https://github.com/sandboxrouting/sandbox-bench) | **NOT REVIEWED** (rate limited) | UNVERIFIED | UNVERIFIED | Nothing. The survival check follows section 8.2 of the spec |
| [jiweiyuan/sandboxbench](https://github.com/jiweiyuan/sandboxbench) | **NOT REVIEWED** | UNVERIFIED | Spec says Apache-2.0; not rechecked | Nothing beyond the spec's own description |
| [amplitudesxd/sandboxbench](https://github.com/amplitudesxd/sandboxbench) | **NOT REVIEWED** | UNVERIFIED | Spec says none; not rechecked | Nothing. Treat as ideas only |
| [General-Intelligence-Company/sandbox-benchmarks](https://github.com/General-Intelligence-Company/sandbox-benchmarks) | **NOT REVIEWED** | UNVERIFIED | Spec says none; not rechecked | Nothing. Treat as ideas only |
| [ejc3/sandbox-bench](https://github.com/ejc3/sandbox-bench) | **NOT REVIEWED** | UNVERIFIED | UNVERIFIED | Nothing. Treat as ideas only |

We also read, for API facts and not for code, the published source of each vendor's SDK (listed in each `providers/*/PROVIDER.md`) and the Boat backend in `apache-airflow-providers-common-ai` 1.3.0 (Apache-2.0), which documents Boat's idempotent create.

## Fork or new: new repo

**Recommendation: a new TypeScript repo, not a fork of `computesdk/benchmarks`.**

1. **It measures through a layer we would have to remove.** Its README says it is "Powered by ComputeSDK" and uses that SDK for every provider. We need to time each vendor's own SDK, see its hidden retries, and reach features that a common layer may flatten, such as memory-preserving pause.
2. **Most of the repo is out of scope.** It also covers object storage, headless browsers and AI gateways, and publishes a composite score, which section 11 of our spec forbids.
3. **The parts we need most are new either way:** a write-ahead ledger, budget reservations, a reaper, survival checks, trace replay with an outside verifier, and cost from raw usage.
4. **Independence is easier to show.** ComputeSDK sells a sandbox router and its benchmark has sponsors. Its README says sponsors cannot influence results; a separate codebase avoids the question.

The cost of this choice is writing our own adapters. ComputeSDK's `@computesdk/*` adapters are MIT and remain a useful cross-check.

What we could not confirm: whether its harness calls providers directly or through ComputeSDK's hosted gateway, because `package.json` and `METHODOLOGY.md` were not readable. If the coupling is lighter than its README suggests, reasons 2 and 3 still hold.
