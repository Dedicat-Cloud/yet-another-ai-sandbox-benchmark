# Build prompt: Boxscore, an AI sandbox benchmark

Paste everything below this line into a coding agent that has an empty repo, a shell and web access.

---

You are building an open-source benchmark for AI agent sandboxes. The code and raw data will be public, and the vendors being measured will try to find mistakes in it. Correctness, fairness and reproducibility matter more than speed of delivery or number of features.

## 1. Goal

Answer one question: **which sandbox completes real agent work most reliably, for the least money, and how fast?**

The headline metric is **cost per completed agent task**. Everything else explains that number.

The benchmark must:

- run the same workload on every provider through one CLI
- report failures and missing features honestly
- never leave a paid sandbox running
- let a stranger with their own API keys reproduce any published number

Non-goals: ranking LLMs, a security audit, GPU benchmarks, and testing hyperscaler products (AWS, Google Cloud, Azure).

## 2. Working rules

1. Work in the phases in section 16. At each gate, stop, show the evidence listed, and wait for approval.
2. **Do not spend money without approval.** Print an estimated cost before any live run. Live runs need an explicit `--live` flag and a budget cap.
3. Do not write provider API calls from memory. Read the provider's current official docs or SDK source first. Record the URL and date read in the adapter's `PROVIDER.md`.
4. If something cannot be verified, mark it `UNVERIFIED`. Never invent an endpoint, price, limit or result.
5. Never publish sample or simulated numbers in a format that could be mistaken for real results.
6. API keys come only from environment variables. Redact them from logs, errors, raw results and screenshots. Never send a provider's control-plane key into a sandbox.
7. If two requirements conflict, stop and ask. If a detail is minor, choose the simpler option and log it in `DECISIONS.md`.

## 3. Prior art

Study these repos before designing anything. Record the commit SHA you reviewed, the license, and what you took from each in `PRIOR_ART.md`.

| Repo | What to learn from it | Reuse |
|---|---|---|
| `computesdk/benchmarks` | Harness structure, provider coverage, burst start, pause/resume, snapshot fan-out, CPU, filesystem, soak and reliability suites | MIT when reviewed. Reuse is fine with attribution |
| `sandboxrouting/sandbox-bench` | Proving that a running process survived a pause, snapshot or fork | Has a LICENSE file. Read it before copying |
| `jiweiyuan/sandboxbench` | Separating "unsupported" from "failed", and timing commands both inside and outside the sandbox | Apache-2.0 per its README. It says its hosted adapters were never run live |
| `amplitudesxd/sandboxbench` | Real builds: Next.js, Django on Postgres, Rust, Docker | **No license file when reviewed. Ideas only, no copied code** |
| `General-Intelligence-Company/sandbox-benchmarks` | Full workflow with app, browser and storage, plus a resource ledger for cleanup | **No license file when reviewed. Ideas only, no copied code** |
| `ejc3/sandbox-bench` | Cost that accounts for billing increments | Check for a license. If there is none, ideas only |
| `masonr/yet-another-bench-script` (YABS) | Hardware baseline that hosting buyers already recognize | Pin a commit and check its license |

Recheck every license yourself. For repos without one, write your own implementation from the behavior described in this document.

**First decision, before writing code:** compare forking `computesdk/benchmarks` with starting a new TypeScript repo that uses parts of it. Consider coupling to their hosted platform, adapter quality, and how much would be deleted. Recommend one in under a page. Default to forking unless the coupling is a real problem.

## 4. Providers

Use these 20. Keep the list in `providers.yaml`, not in code.

**Priority 1:** E2B, Daytona, Modal, Vercel Sandbox, Cloudflare Sandbox, Boat, InstaBox, Superserve, Freestyle, Isorun

**Priority 2:** Agent 37, Orgo, machine0, microsandbox, Dedalus Labs, Blaxel, Archil, Beam, Runloop, Arker

For each provider, record:

- product name and tier tested, SDK version, API version
- isolation type, and whether the vendor documents it or you observed it
- regions, sizes, concurrency quota, session limit
- support for pause, resume, snapshot, fork, memory state, Docker, custom images, egress rules, inbound ports
- billing model: rate, increment, minimum charge, active-CPU billing, idle, storage and egress charges
- underlying host, if known. For example, machine0 says it runs on DigitalOcean
- terms of service on benchmarking and publishing results. **Flag any restriction to me before running**

Put each provider in one class and never publish a single ranking across classes:

- **Fast-start sandboxes:** short-lived, optimized for creation speed
- **Persistent computers:** full VMs meant to stay up
- **Other:** self-hosted, local-first or storage-first products such as microsandbox and Archil

Assign classes from evidence and write down why. A product with two modes gets two entries.

Add two controls:

- `fake`: an in-memory provider with configurable latency, errors and leaks, for testing the harness
- `reference`: a plain dedicated Linux server over SSH, to show what the hardware tests report without a sandbox layer

## 5. Architecture

Default stack: TypeScript on current Node LTS, strict mode, pnpm, Vitest. Guest-side probes are one static binary (Go or Rust) for x86-64 and arm64, so results do not depend on which interpreters are installed.

```text
cli/          commands and config loading
core/         scheduler, budget, ledger, retries, clocks
providers/    one folder per adapter, each with PROVIDER.md
suites/       one folder per test suite
probe/        static guest binary
fixtures/     pinned repos, images, tool-call traces
pricing/      dated price files with source URLs
stats/        percentiles, intervals, comparisons
report/       JSON, CSV, Markdown and static site output
results/      raw, append-only
docs/         methodology, limitations, disclosures
```

### Adapter contract

```ts
interface SandboxProvider {
  id: string;
  capabilities(): Promise<Capabilities>;
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  exec(h: SandboxHandle, cmd: Command): Promise<ExecResult>;
  upload(h: SandboxHandle, data: Uint8Array, path: string): Promise<void>;
  download(h: SandboxHandle, path: string): Promise<Uint8Array>;
  pause?(h: SandboxHandle): Promise<PauseRef>;
  resume?(ref: PauseRef): Promise<SandboxHandle>;
  snapshot?(h: SandboxHandle): Promise<SnapshotRef>;
  restore?(ref: SnapshotRef): Promise<SandboxHandle>;
  fork?(h: SandboxHandle, count: number): Promise<SandboxHandle[]>;
  exposePort?(h: SandboxHandle, port: number): Promise<string>;
  destroy(h: SandboxHandle): Promise<void>;
  deleteSnapshot?(ref: SnapshotRef): Promise<void>;
  listOwned(runId: string): Promise<ResourceRef[]>;
}
```

Adapter rules:

- Tag every resource with the run ID, or use a name prefix if tags are unavailable.
- Do not hide retries. Disable SDK retries if possible. Otherwise document them.
- Never emulate a missing feature silently. "Snapshot then create" may be reported as fork only if labeled `emulated`.
- Keep adapters thin. Workload logic belongs in the suites.
- Every adapter passes the same conformance test before it can join a run.

### Result status

Every attempt ends in exactly one status:

- `ok`: finished and verified
- `failed`: the provider or workload failed
- `timeout`: exceeded the published limit
- `quota`: blocked by an account limit
- `unsupported`: the provider does not offer it
- `harness_error`: our fault
- `skipped`: not attempted, with a reason

`unsupported` is never scored as zero or shown as a failure. `quota` is reported separately from capacity. `harness_error` is excluded from provider scores, but its count is published.

## 6. Test conditions

- **Main size:** 2 vCPU, 4 GB RAM, at least 10 GB disk. If unavailable, use the closest larger size and label it. Also run a "provider default" pass.
- **Verify the size from inside.** Record cgroup limits, visible cores, memory, CPU model, kernel and architecture. Requested, documented and measured size are three separate fields.
- **Image:** one pinned Ubuntu LTS image by digest, with the same Git, Node, Python and build-tool versions. Also test the provider's stock image for startup.
- **Region:** the closest available region to a common location. Run a controller near each provider, plus one fixed controller for a "typical remote user" view. Never mix the two in one chart.
- **Network baseline:** record round-trip time from controller to provider API with every batch.
- **Order:** randomize and interleave providers within each block. Never run all of one provider and then all of another.
- **Time:** spread runs over at least 7 days, covering peak and off-peak hours.
- **Accounts:** ordinary paid accounts we pay for. No vendor-tuned accounts, private pools or raised limits unless disclosed and published separately.
- **Caches:** label each start `cold`, `warm` or `unknown`. Do not call a start cold unless you can explain why it is.

## 7. Clocks

- Measure durations on the controller with a monotonic clock.
- Never subtract a sandbox timestamp from a controller timestamp.
- For every command record both controller-observed time and in-sandbox time. The difference is transport overhead and is its own metric.
- Include connection setup in the first request. Measure later requests separately on a warm connection.
- For burst tests, make sure the controller is not the bottleneck. Record its CPU, memory, open sockets and event-loop delay, and void the batch if it saturates.

## 8. Test suites

Each suite needs a config file, a verification step, a timeout, a cost estimate and a test against `fake`.

### 8.1 Startup

Measure from the create call to verified output of the first command.

- single start, 100 attempts
- bursts of 10, 100 and 1,000, subject to quota and budget
- stock image, and a custom image of about 2 GB
- first use of a new image, separately from later uses

Record: API accepted, reported ready, first command sent, first output, and sandboxes still alive after 60 seconds. Report success rate next to latency. A fast provider that loses sandboxes must not look good.

### 8.2 Pause and resume

- pause for 5 minutes, 1 hour and 24 hours
- a light case and a case holding 2 GB of random data in memory. If that does not fit safely, use 1 GB everywhere and say so

**Survival check.** Before pausing, start a process that increments a counter and holds random data in RAM. Record its PID, start time, data hash and counter. After resuming, check each separately:

- files intact by hash
- same process, by PID and start time
- memory intact by hash
- counter still increasing
- a listening local server still answers
- outbound network works

A restarted process fails the memory check even if files survived. Also time a full read of the restored memory, because some systems restore lazily and look fast until the data is touched.

### 8.3 Snapshot and fork

- time to create a snapshot, small and large state
- time to restore into a new sandbox
- fan-out to 1, 10 and 100 copies: first ready, median ready, last ready
- the same survival checks on every copy
- isolation: a file and a memory value changed in one copy must not appear in the others or in the parent
- identity: check whether copies share machine ID, hostname, SSH host keys or random-number state, and report duplicates

### 8.4 CPU and memory

- single-core and all-core throughput, using integer, floating-point, compression and hashing work
- memory bandwidth and latency
- process creation rate
- **delivered vCPU ratio:** all-core throughput divided by single-core throughput, compared with vCPUs sold
- CPU steal and cgroup throttling counters, where visible
- a 15-minute sustained run, to expose burst credits
- noisy neighbors: a short fixed probe every hour for 24 hours on fresh sandboxes, reporting variation between sandboxes and over time

### 8.5 Disk

- `fio` 4K random read, write and 70/30 mixed at queue depths 1 and 32
- 1 MB sequential read and write
- fsync latency at p50, p95 and p99
- small files: create, stat, read and delete 10,000 files
- `git clone` from a local bundle, and dependency install from a local cache, so the network is excluded

Use a test file larger than RAM where disk size allows. Try direct I/O first. If it is unavailable, record the fallback and do not chart those results beside direct I/O results.

### 8.6 Network

- latency and throughput to GitHub, npm, PyPI and a container registry
- DNS and TLS setup time
- connection latency to major LLM API hosts, using no key and no model request
- sandbox to controller and controller to sandbox throughput
- time until an exposed port answers publicly
- whether an egress deny rule really blocks TCP, UDP, DNS and IPv6

Keep request volume low against third-party services. Use our own endpoint for heavy throughput tests.

### 8.7 YABS hardware baseline

- Vendor a pinned commit and verify its checksum. Never pipe a live script into a shell.
- Use its JSON output. Confirm the flags from the pinned version's README.
- Run once per provider and size, then hourly for 24 hours on fresh sandboxes for Priority 1.
- Record which parts ran. Geekbench may not fit in memory, `iperf3` ports may be blocked, and `fio` may behave differently under gVisor.
- Geekbench publishes results to a public page. Say so in the docs and provide a flag to skip it.
- Present YABS as a baseline. It never feeds the headline metric.

### 8.8 Agent task

This is the most important suite. **Do not call an LLM.** Replay a fixed list of tool calls so every provider does identical work.

Build five tasks from small, permissively licensed repos pinned by commit:

1. **Node:** clone, install, type-check, run tests, apply a scripted wrong fix, see tests fail, apply the right fix, pass
2. **Python web app with Postgres:** start services, migrate, run integration tests, fix a bug, retest
3. **Rust or Go:** clean build, edit, incremental build, test
4. **Browser:** start a web app, drive it with headless Chromium, assert on page content, take a screenshot
5. **Long session:** 150 small read, search, edit and shell calls with realistic pauses, including one pause and resume where supported

Rules:

- Each trace is a versioned JSON file of tool calls, expected results and think-time gaps.
- Run each trace twice: with think time, for realistic cost, and without, for speed.
- Success means a verifier outside the sandbox confirms the final files and test results. An exit code alone is not enough.
- Use a local package mirror or cache for the main run, so npm or PyPI trouble is not blamed on a provider. Run a smaller live-registry pass separately.
- Provide a Docker-in-sandbox variant, reported only as a capability and time, never as part of the base score.
- At least 30 attempts per task per provider.

### 8.9 Reliability

- create, exec and destroy success rates with confidence intervals
- 24-hour soak of 10 sandboxes with a heartbeat every 30 seconds. Record losses, restarts, clock jumps and lost files
- behavior at the documented concurrency limit: clear error, queueing or silent failure
- error quality: is the error typed, documented and actionable?
- cleanup: how long until a destroyed sandbox stops appearing in the API

Do not exceed documented limits or stress a provider on purpose.

### 8.10 Capabilities

Pass, fail or unsupported, with evidence for each. No score.

Docker inside the sandbox, nested virtualization, root access, systemd, FUSE, inbound ports, WebSocket, egress allowlist, secrets kept outside the sandbox, custom images, persistent volumes, GPU, regions, self-hosting, audit logs, maximum session length.

Record isolation as documented by the vendor. Do not attempt sandbox escapes or probe other tenants.

## 9. Cost

Compute cost from raw usage and a dated price file. Never hard-code a price in code.

Each price entry needs: rate, unit, billing increment, minimum charge, what counts as active, storage, snapshot, egress and plan fees, currency, source URL and date checked. Fail the report if a price is more than 30 days old, unless overridden with a visible warning.

Report:

- **cost per completed task** = total cost of *all* attempts, including failures and retries, divided by verified successes
- cost per 1,000 thirty-second commands, which exposes minimum charges and rounding
- cost of an idle sandbox for 8 hours, both running and paused
- cost of one agent working 8 hours a day for 21 days
- fixed plan fees, shown separately and also spread over 1,000 and 100,000 tasks

Ignore free credits. Where a provider exposes billing data, compare the estimate with the actual charge and publish the difference. If they disagree by more than 5%, investigate before publishing.

If a provider has zero successes, report cost per task as "not completed", not infinity or zero.

## 10. Statistics

- Publish p50, p95, p99, minimum, maximum, count and failure rate. Do not publish p99 from fewer than 500 successful samples. Leave it blank.
- Use bootstrap 95% confidence intervals for latency and Wilson intervals for success rates.
- Runs in one batch are not independent. Resample by batch, not by single attempt.
- Do not remove outliers. If a batch is voided, publish the reason and keep the raw data.
- Do not declare a winner when the difference is within the uncertainty. Show a tie.
- Fix the metrics, sample sizes and exclusion rules in `METHODOLOGY.md` **before** the first full run. Log every later change with a date.

## 11. Scoring

- Publish each category on its own first.
- Rank by cost per completed task within each provider class, and show completion rate and p95 task time beside it.
- Do not create a blended 0-100 score. If users want one, let them set their own weights in the site and show those weights in the URL.
- A provider below 95% task completion is listed but marked "below reliability threshold".

## 12. Safety and spend

- Hard budget caps per run, provider and day. Reserve the estimated worst-case cost before each create and stop when the cap would be exceeded.
- Write every resource to a durable ledger **before** the create call, then update it with the returned ID. This catches resources whose create call timed out.
- Clean up in `finally`, on SIGINT and SIGTERM, and at the start of the next run.
- `boxscore reap` lists and deletes leftover resources belonging to our run IDs. It must never touch anything else.
- Set the shortest provider-side auto-stop that the test allows.
- After each run, query the provider and fail loudly if any owned resource remains.
- Use dedicated benchmark accounts with no production data.

## 13. Raw data

One append-only JSONL record per attempt:

```json
{
  "schema": 1,
  "run_id": "string",
  "batch_id": "string",
  "attempt": 1,
  "provider": "string",
  "provider_class": "fast_start",
  "suite": "startup",
  "case": "burst_100_stock",
  "status": "ok",
  "error": null,
  "started_at": "UTC ISO 8601",
  "size": { "requested": {}, "documented": {}, "measured": {} },
  "region": { "provider": "string", "controller": "string", "rtt_ms": 0 },
  "versions": { "harness": "git sha", "sdk": "string", "image": "digest", "trace": "string" },
  "timings_ms": {},
  "metrics": {},
  "verification": {},
  "usage": {},
  "cost_usd": { "estimated": null, "billed": null, "price_file": "string" }
}
```

Use null for unknown values, never zero. Validate every record against a JSON Schema. Every published number must be traceable to its raw records with `boxscore explain <metric>`.

## 14. CLI

```text
boxscore providers                      list adapters, capabilities and missing keys
boxscore doctor <provider>              check config and auth, creates nothing
boxscore conform <provider> --live      run the adapter conformance test
boxscore plan --config full.yaml        show attempts, duration and estimated cost
boxscore run --config quick.yaml --live --budget 10
boxscore resume <run_id>                continue without repeating finished attempts
boxscore reap [--dry-run]               delete leftover benchmark resources
boxscore report <run_id>                build JSON, CSV, Markdown and the site
boxscore explain <metric>               trace a published number to raw records
boxscore compare <run_a> <run_b>        show changes with uncertainty
```

Ship three configs:

- `smoke`: one attempt of each supported operation
- `quick`: startup, 5-minute resume, one agent task and cost
- `full`: everything

## 15. Report site

A fast static site that works on a phone.

- Home: cost per completed task, completion rate and p95 time, by provider class
- One page per provider: results, capabilities, limits, raw data and the exact commands to reproduce it
- One page per suite: distribution charts, not bar charts of averages
- Methodology, limitations, changelog, corrections and disclosures
- Every chart shows sample size, date range, region and size, with a CSV download
- Failures and unsupported features are visible without hovering

**Disclosure, shown on the home page:** the author founded DEDICAT, which sells dedicated server hosting. List any sponsorship, credits, investment or customer relationship with a tested provider. No provider can pay for placement.

**Vendor review:** give every provider the same 7-day window to report factual errors before publication. Publish their response. Accept fixes to adapters through public pull requests, and rerun all affected providers, not only the one that complained.

## 16. Phases and gates

**Phase 0: research.** `PRIOR_ART.md`, fork-or-new recommendation, `providers.yaml` with sources, terms-of-service flags, open questions.
*Gate: I approve the approach and the provider list.*

**Phase 1: core.** CLI, `fake` provider, ledger, budget, statuses, schema, statistics, and reaper, with tests.
*Gate: fault-injection tests pass. No live calls yet.*

**Phase 2: first three live adapters.** E2B, Daytona and Boat, through conformance and `smoke`.
*Gate: real output, zero leftover resources, and actual spend compared with the estimate.*

**Phase 3: minimum useful benchmark.** Startup, pause/resume, agent tasks 1 and 2, cost and basic report, for all Priority 1 providers.
*Gate: I review the raw data and methodology before anything is published.*

**Phase 4: depth.** Snapshot and fork, CPU, disk, network, YABS, reliability and the remaining agent tasks.

**Phase 5: breadth.** Priority 2 providers, site, vendor review and scheduled reruns.
*Gate: I approve publication.*

## 17. Harness tests

Use `fake` to prove that:

- a create call that times out after the provider made the sandbox does not leak it
- killing the process mid-run leaves nothing behind after `boxscore reap`
- the budget cap stops a run before it is exceeded, including under concurrency
- a restarted process is caught by the survival check
- an unsupported feature never counts as a failure or a zero
- a hidden SDK retry is detected
- known latency distributions produce the correct percentiles and intervals
- cost math handles rounding, minimum charges, active-CPU billing and failed attempts
- secrets never appear in logs or results
- `boxscore resume` does not duplicate attempts

## 18. Definition of done

- A new user can clone the repo, add one key and finish `quick` by following only the README.
- Every published number can be traced to raw records and a harness commit.
- Two `quick` runs on the same day agree within their stated uncertainty, or the difference is explained.
- No sandbox, snapshot or volume remains after any run.
- Every adapter has verified docs links, a passing conformance test and a dated price entry.
- The limitations page states what this benchmark cannot tell you.

## 19. Start here

Do Phase 0 only. Do not write harness code yet. Reply with:

1. your fork-or-new recommendation and the main reason
2. the provider table, with unknowns marked `UNVERIFIED`
3. any license or terms-of-service problems
4. an estimated cost and duration for `smoke`, `quick` and `full`, with your assumptions
5. up to five questions whose answers would change the design
