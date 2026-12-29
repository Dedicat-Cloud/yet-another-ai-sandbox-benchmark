# Methodology

Version 1, 2026-12-25. Fixed before any full run. Every later change goes in the log at the end, with a date.

## What is measured

| Suite | Clock starts | Clock stops | Success means |
|---|---|---|---|
| `startup` | create call | verified output of the first command (`first_output_ms`) | output is correct, and a file written at the start reads back 60 seconds later |
| `pause_resume` | resume call | verified output of the first command (`resume_first_output_ms`) | everything the vendor documents as kept was kept |
| `isolation` | delete confirmed | sandbox gone from the provider's list (`delisted_ms`) | a second sandbox sees no file or process of the first, and nothing is left after the delete |
| `agent_task` | first tool call | last tool call, minus think time (`work_ms`) | files and test results fetched from the sandbox pass a check on the controller |
| `yabs` | script start | script end | readable results. A hardware baseline only |

The headline is **cost per completed agent task**: the cost of all counted attempts, failures included, divided by verified successes.

## Rules

- **Clock:** the controller's monotonic clock. Sandbox and controller timestamps are never subtracted from each other. The guest probe times each command inside the sandbox; the difference is transport overhead.
- **Order:** time is split into batches. Each batch holds every provider in shuffled order, seeded by the run ID. A provider never has two units in flight at once.
- **Size:** 2 vCPU, 4 GB, 10 GB disk. If a provider does not sell that, we use the next larger size and label it. Requested, documented and measured size are stored separately.
- **Counted attempts:** `ok`, `failed` and `timeout`. `quota`, `unsupported` and `skipped` are shown but not scored. `harness_error` is our fault: not scored, always shown.
- **Voided batches:** if the controller's event-loop delay p99 passes 200 ms, that unit is voided. The records stay, with the reason.
- **Outliers** are never removed.
- **Percentiles:** linear interpolation. p99 needs 500 successful samples.
- **Intervals:** latency and cost use a bootstrap that resamples whole batches, and need at least 5 batches. Success rates use Wilson intervals.
- **Ties:** providers whose cost intervals overlap are shown as tied. No ranking across provider classes, and no blended score.
- **Threshold:** below 95% completion a provider is listed and marked.
- **Cold starts:** we cannot see provider caches, so every start is labeled `unknown`.
- **Retries:** SDK retries are turned off where the SDK allows it. Otherwise repeated requests are counted and stored with each attempt.
- **Think time:** an agent waits for its model between tool calls. The traces pause 10 to 15 seconds after each call, and that time is billed. Without it the task is a CI job. `work_ms` leaves the pauses out; the cost keeps them.
- **Idle wait:** the 60 seconds in `startup` are spent paused where the provider can pause, and running where it cannot. The check is that state comes back, not that an idle sandbox stayed up.
- **Held connection:** `pause_resume` cases with `postgres: true` keep a psql connection to a Postgres in the sandbox open across the pause, and time the first statement on it after the resume (`pg_first_query_ms`). The client process and its connection are stored apart, and a lost connection adds the time to open a new one. The connection is loopback, so this says nothing about a database outside the sandbox.
- **Isolation:** a sandbox holds a marked file, a marked process and an open port. A second sandbox of the same account looks for them. A port it can reach is recorded (`network_private`), not failed, because some vendors share a network within an account on purpose. Only the addresses the first sandbox sees on itself are tried, and only our own sandboxes. The simulator has no isolation, so this suite always fails there.
- **Cleanup:** the first sandbox is then deleted. It must leave the provider's list within 60 seconds, and a new sandbox must find no marker and no answer on the old addresses. The new one may be on another host, so this does not prove that disks are wiped. Files and processes a task leaves inside its own sandbox are not scored: the task does the same everywhere.
- **Outbound traffic:** the default is recorded (`outbound_open`: can a new sandbox reach the npm registry over TCP?). Outbound control, meaning whether a deny rule really blocks TCP, UDP, DNS and IPv6, is not tested yet: our adapters have no common way to set such a rule.
- **Cost:** raw usage and a dated price file. Billing is assumed to run from the create call to the delete request that worked. Free credits are ignored. Plan fees are shown apart. Charges we cannot price are named.

## Sample sizes for a full run

100 single starts, 10 bursts of 10, 3 bursts of 100, 10 pauses of 5 minutes per memory size, 10 more with a held Postgres connection, 5 of 1 hour, 2 of 24 hours, 10 isolation checks, and 30 attempts per agent task with and without think time.

## Fast mode

`--fast` caps the pause at 30 seconds and the state wait at 10 seconds, drops think time, takes at most 2 batches, leaves out YABS, and stops starting work after 15 minutes. The checks are the same. Results are labeled and must not be published or compared with a full run.

## Change log

- 2026-12-25: version 1.
- 2026-12-27: think pauses raised from 0 to 6 seconds to 10 to 15 seconds (traces are now version 2), and `quick` runs with them. The `startup` wait checks a file instead of an echo, and is spent paused where possible; `alive_check_s` is now `state_check_s`. Added the held Postgres connection to `pause_resume`. No full run existed, so nothing published changes.
- 2026-12-29: added the `isolation` suite: what a neighbor sandbox can see, what is left after a delete, and whether outbound traffic is open by default.
