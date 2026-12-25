# Yet Another AI Sandbox Benchmark

An open benchmark for AI agent sandboxes. It answers one question: **which sandbox completes real agent work most reliably, for the least money, and how fast?** The headline metric is **cost per completed agent task**.

> **Status: there are no results yet.** All ten Priority 1 adapters are written from vendor docs and SDK source, and **none has run against a live service**. Everything has been tested against a simulator only. Details: [STATUS.md](STATUS.md).

**Disclosure:** the author founded DEDICAT, which sells dedicated server hosting. No provider can pay for placement. No sponsorship, credits or investment to list.

## Try it free, with no keys

You need Linux, Node 22.18 or newer, [pnpm](https://pnpm.io/installation), Git and tar.

```bash
pnpm install
pnpm bench run --config quick --simulate --fast
```

The simulator runs our own test commands in folders on your computer. It makes no provider calls and costs nothing. It downloads three npm packages once and checks their checksums. Every number it prints is labeled SIMULATED.

The last lines give the command that writes the report:

```bash
pnpm bench report <run_id>
```

The simulator needs Linux. On macOS or Windows, use a Linux container or VM. Real runs have not been tried outside Linux.

## Run it for real, with one key

> **This costs money.** You pay the provider. Set `--budget` to the most you are willing to spend on the run. Costs are estimated from list prices and exclude plan fees and data transfer, so your bill can differ.

1. Put the provider's key in your environment. [.env.example](.env.example) lists the names.

   ```bash
   export ISORUN_API_KEY=...
   ```

2. Check the key. This creates nothing.

   ```bash
   pnpm bench doctor isorun
   ```

3. Test the adapter. It uses up to two small sandboxes.

   ```bash
   pnpm bench conform isorun --live --budget 1
   ```

4. See the cost first, then run.

   ```bash
   pnpm bench plan --config quick --fast --providers isorun
   pnpm bench run --config quick --fast --providers isorun --live --budget 2
   ```

5. Make sure nothing is left behind.

   ```bash
   pnpm bench reap
   ```

The project owner has permission to benchmark these providers. If you run this yourself, check that their terms allow it: [docs/TERMS_REVIEW.md](docs/TERMS_REVIEW.md).

## Fast mode

Add `--fast` to any config. Pauses of 5 minutes, 1 hour and 24 hours become one 30-second pause, samples shrink to two, providers run side by side, and no new work starts after 15 minutes. Use `--max-minutes` to change the limit. The checks are the same, but the results are too small to publish, and reports say so.

| Config | What it does | One provider | With `--fast` |
|---|---|---|---|
| `smoke` | one attempt of each operation | about 3 min | about 3 min |
| `quick` | startup, 5-minute pause, Node agent task, cost | about 36 min | about 6 min |
| `full` | everything built so far, for 7 or more days | days | about 15 min |

## Compare with your own server

A separate script runs the same tests in Firecracker microVMs on bare metal and shows how busy a server must be to beat each hosted provider on cost. The price comparison needs no server:

```bash
pnpm metal cost --server-monthly 250 --server-mem 256 --server-threads 64
```

It can also rent a server by the hour from Latitude.sh, OVHcloud, Hetzner or phoenixNAP, check it, and delete it again. See [metal/README.md](metal/README.md).

## Commands

| Command | What it does |
|---|---|
| `bench providers` | adapters, features and missing keys |
| `bench doctor <provider>` | checks keys, creates nothing |
| `bench conform <provider> --live` | adapter conformance test |
| `bench plan` | attempts, time and estimated cost |
| `bench run` | runs a config |
| `bench resume <run_id>` | continues without repeating finished attempts |
| `bench reap [--dry-run]` | deletes leftover benchmark resources, and nothing else |
| `bench report <run_id>` | JSON, CSV and Markdown |
| `bench explain <metric>` | the raw records behind a number |
| `bench compare <run_a> <run_b>` | changes, with uncertainty |

Run them as `pnpm bench <command>`. `pnpm bench --help` lists the options.

## How it keeps you safe

- Nothing real runs without `--live` and `--budget`.
- The worst-case cost is reserved before each sandbox is created, and the run stops before a cap is passed.
- Every sandbox is written to a ledger before it is requested, so a crash cannot hide one.
- After each run the provider is asked what is left. Leftovers are an error, not a footnote.
- Keys are read from the environment, never sent into a sandbox, and removed from logs and results.

## More

- [Methodology](docs/METHODOLOGY.md) and [limitations](docs/LIMITATIONS.md)
- [Provider list](providers.yaml) and [prices](pricing/2026-12-25.yaml), with sources
- [Decisions](DECISIONS.md), [prior art](PRIOR_ART.md) and the [full specification](docs/BUILD_PROMPT.md)

To work on the code, run `pnpm check` (types, lint and tests).

## License

[WTFPL version 2](LICENSE), the same as YABS. The software comes with no warranty. The prebuilt probe includes parts of Go under its [BSD license](probe/dist/GO-LICENSE).
