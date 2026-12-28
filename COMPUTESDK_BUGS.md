# ComputeSDK: failures seen on 27 and 28 December 2026

SDK: computesdk@4.2.1 in the latest run. These runs all went through ComputeSDK, so we can't tell whether ComputeSDK, the provider or our adapter caused a failure.

## MIOSA: all 9 agent task and pause attempts failed (421 misdirected)

| Time (UTC) | Test | Error | Request ID |
|---|---|---|---|
| 2026-12-28 14:21:23 | agent_task / node | MIOSA runCommand failed: runner request failed with 421 misdirected | req_2ffa685653924038 |
| 2026-12-28 14:21:31 | pause_resume / light_30s | MIOSA runCommand failed: runner request failed with 421 misdirected | req_2bfc1a1f5cc04c35 |
| 2026-12-28 14:21:38 | agent_task / python_postgres | MIOSA runCommand failed: runner request failed with 421 misdirected | req_ce49f0ab729b4c8d |
| 2026-12-28 14:21:45 | agent_task / node | MIOSA runCommand failed: runner request failed with 421 misdirected | req_9ad49d2c625744eb |
| 2026-12-28 14:21:52 | agent_task / python_postgres | MIOSA runCommand failed: runner request failed with 421 misdirected | req_c4911472a80d4437 |
| 2026-12-28 14:22:00 | pause_resume / light_30s | MIOSA runCommand failed: runner request failed with 421 misdirected | req_380f274f38b54e0e |
| 2026-12-28 14:22:08 | agent_task / node | MIOSA runCommand failed: runner request failed with 421 misdirected | req_ec95c171fe2e45e5 |
| 2026-12-28 14:22:15 | pause_resume / light_30s | MIOSA runCommand failed: runner request failed with 421 misdirected | req_24c43b004b6d47e6 |
| 2026-12-28 14:22:22 | agent_task / python_postgres | MIOSA runCommand failed: runner request failed with 421 misdirected | req_f6dc2ce628804ce2 |

## Sprites: control endpoint unavailable

| Time (UTC) | Test | Error | Request ID |
|---|---|---|---|
| 2026-12-27 21:07:59 | agent_task / python_postgres | ComputeSDK Runtime command failed: read: control endpoint unavailable after status recheck | req_db54d69398b34eee |
| 2026-12-27 21:13:39 | agent_task / python_postgres | ComputeSDK Runtime command failed: read: control endpoint unavailable after status recheck | req_e917b6c8aecc45a0 |
| 2026-12-28 06:45:47 | agent_task / python_postgres | ComputeSDK Runtime command failed: read: control endpoint unavailable after status recheck | req_9e342d4640864024 |
| 2026-12-28 06:50:32 | agent_task / python_postgres | ComputeSDK Runtime command failed: read: control endpoint unavailable after status recheck | req_941a3e43befb4ed8 |

## Single failures

### Archil

| Time (UTC) | Test | Error | Request ID |
|---|---|---|---|
| 2026-12-27 19:20:07 | startup / single_stock | ComputeSDK Runtime command failed: wait: control endpoint unavailable after command started | req_2752c54facd04ce3 |

### Daytona

| Time (UTC) | Test | Error | Request ID |
|---|---|---|---|
| 2026-12-27 19:20:07 | startup / single_stock | ComputeSDK Runtime command failed: invoke: HTTP 404 | req_9d5f9a9513764e20 |

### Mosaic: pause refused with 409 sandbox_busy

| Time (UTC) | Test | Error | Request ID |
|---|---|---|---|
| 2026-12-27 21:18:00 | pause_resume / light_30s | pause: mosaic couldn't pause the sandbox: Mosaic API request failed (409): sandbox_busy: sandbox has running processes; stop them before pausing: Another call is holding this sandbox — a pause, a fork or a snapshot is in flight. Wait for it and retry; a sandbox serves one lifecycle operation at a time. | req_5a5383f043604c9b |

### Sail: resume failed

| Time (UTC) | Test | Error | Request ID |
|---|---|---|---|
| 2026-12-27 21:19:37 | pause_resume / light_30s | resume: fetch failed |  |

## Timeouts

These are our own time limits, so they may only mean a slow start or command.

| Provider | Time (UTC) | Test | Limit hit |
|---|---|---|---|
| sail | 2026-12-27 21:12:51 | agent_task / node | create exceeded 120000 ms |
| uno | 2026-12-27 21:20:13 | agent_task / node | exec exceeded 45000 ms |
| sail | 2026-12-27 22:44:00 | startup / single_stock | create exceeded 120000 ms |
| briq | 2026-12-27 22:54:26 | startup / single_stock | create exceeded 120000 ms |
| isorun | 2026-12-27 22:54:26 | pause_resume / light_30s | exec exceeded 45000 ms |
| sail | 2026-12-27 22:54:26 | startup / single_stock | exec exceeded 75000 ms |
| tensorlake | 2026-12-27 22:54:26 | startup / single_stock | create exceeded 120000 ms |
| uno | 2026-12-27 22:54:26 | pause_resume / light_30s | create exceeded 120000 ms |
| sprites | 2026-12-27 22:54:26 | startup / single_stock | create exceeded 120000 ms |
| namespace | 2026-12-27 22:54:26 | startup / single_stock | create exceeded 120000 ms |
| mosaic | 2026-12-27 22:54:26 | pause_resume / light_30s | create exceeded 120000 ms |
| lithosbox | 2026-12-27 22:54:26 | agent_task / node | exec exceeded 45000 ms |
| novita | 2026-12-27 23:11:24 | agent_task / node | exec exceeded 45000 ms |
