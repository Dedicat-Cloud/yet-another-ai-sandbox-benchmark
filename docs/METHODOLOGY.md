# Methodology

Version 1, 2026-12-25. Fixed before any full run. Every later change goes in the log at the end, with a date.

## What is measured

| Suite | Clock starts | Clock stops | Success means |
|---|---|---|---|
| `startup` | create call | verified output of the first command (`first_output_ms`) | output is correct, and the sandbox still answers 60 seconds later |
| `pause_resume` | resume call | verified output of the first command (`resume_first_output_ms`) | everything the vendor documents as kept was kept |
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
- **Cost:** raw usage and a dated price file. Billing is assumed to start at the create call. Free credits are ignored. Plan fees are shown apart. Charges we cannot price are named.

## Sample sizes for a full run

100 single starts, 10 bursts of 10, 3 bursts of 100, 10 pauses of 5 minutes per memory size, 5 of 1 hour, 2 of 24 hours, and 30 attempts per agent task with and without think time.

## Fast mode

`--fast` caps the pause at 30 seconds and the liveness wait at 10 seconds, drops think time, takes at most 2 batches, leaves out YABS, and stops starting work after 15 minutes. The checks are the same. Results are labeled and must not be published or compared with a full run.

## Change log

- 2026-12-25: version 1.
