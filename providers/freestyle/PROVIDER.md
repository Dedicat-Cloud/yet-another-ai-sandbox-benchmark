# Freestyle VMs

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: freestyle@0.2.26
- Keys: `FREESTYLE_API_KEY`
- Terms: UNVERIFIED, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, snapshot_gib_month

## Things to know

- Size comes from the snapshot a VM boots from, so we use the default 4 vCPU / 8 GiB / 32 GB and label it.
- A VM has no network until a firewall rule allows it. The adapter allows outbound traffic only.
- There is no working-directory option, so the adapter prefixes `cd`.

## Sources, read 2026-12-25

- https://www.freestyle.sh/docs/vms/pricing-and-limits.md
- https://www.freestyle.sh/pricing
- https://www.freestyle.sh/docs/vms/lifecycle
- Published source of `freestyle@0.2.26`

## Before trusting it

Run `bench conform freestyle --live --budget 1` and compare the measured size with the size sold.
