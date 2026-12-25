# Self-hosted Firecracker benchmark

Runs the same startup, pause and agent-task tests as the hosted benchmark, but in [Firecracker](https://github.com/firecracker-microvm/firecracker) microVMs on your own server. Then it compares the cost with hosted providers.

> **UNVERIFIED.** This has not booted a real microVM yet, because the machine it was built on has no KVM. The VM handling was tested against a stand-in that speaks Firecracker's documented API, and the guest's boot script and agent were tested on real disks. Expect to fix something on the first real run.

**Conflict of interest:** the author founded DEDICAT, which sells dedicated servers. Reports show every input so you can check them.

## Compare prices without running anything

```bash
pnpm metal cost --server-monthly 250 --server-mem 256 --server-threads 64
```

This works on any Linux machine. It shows how many sandboxes must be running, on average around the clock, before the server is cheaper than each hosted provider's list price.

## Run it

You need a Linux server with KVM (a real one, not a VM), root, Docker, `iproute2`, `iptables`, `e2fsprogs` and `curl`, plus Node 22.18+ and pnpm. **Use a machine with nothing important on it:** setup turns on IP forwarding and adds firewall rules.

```bash
sudo pnpm metal setup
sudo pnpm metal conform
sudo pnpm metal run --server-monthly 250 --fast
sudo pnpm metal report <run_id>
```

`setup` downloads Firecracker v1.18.0 and a guest kernel from Firecracker's CI bucket, records their checksums, and builds an Ubuntu 24.04 guest image. `--fast` takes about 15 minutes. Without it, a run takes many hours.

To compare with hosted runs you have really made, add them to the report:

```bash
sudo pnpm metal report <run_id> --hosted <hosted_run_id>
```

Without `--hosted`, the hosted figures are **estimates**: list price times the time one task took on your server. The report labels them.

When you are done:

```bash
sudo pnpm metal reap
sudo pnpm metal teardown
```

## How the cost works

A hosted sandbox costs money only while it runs. A server costs the same whether it is busy or idle. So the report does not give one winner. It gives the point where the winner changes:

1. The agent tasks run 1, 2, 4, 8 and more at a time, until memory is full.
2. The best level is the one that finishes the most verified tasks per hour with at least 95% success.
3. Cost per task is the server's hourly cost divided by that rate, shown for a server that is 100%, 75%, 50%, 25%, 10% and 5% busy.
4. For each hosted provider you get how busy the server must be to beat it, or "never".

Add `--ops-monthly` to count your own time, which hosted prices include. Reports also list what is left out, such as a second server for failover.

## How it works

- Each microVM has its own folder and process. The root disk is shared and read-only; writes go to a private 10 GB sparse disk.
- Commands and files go over vsock to a small agent in the guest. It does not listen on the network.
- Pause writes the VM's memory to disk and ends the process, so a paused VM uses no RAM. That is what hosted providers sell.
- Every microVM is in the same ledger the hosted benchmark uses, and has a kill timer in case the harness dies.
- Set `YAASB_FC_DEBUG=1` to get the guest's console in `metal/assets/state/vms/<name>/fc.log`.

## Read this before comparing speed

- The harness runs on the server itself, so startup times here have no network delay. Hosted times do.
- It also uses some of the server's CPU, which slightly lowers the task rate.
- The guest image has every tool installed. Hosted runs may have to install some first; that time is reported apart from the task.
- It runs without Firecracker's jailer, which its docs expect in production.
