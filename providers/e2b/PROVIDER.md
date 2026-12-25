# E2B Sandbox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: e2b@2.68.0
- Keys: `E2B_API_KEY`
- Terms: competitor_clause, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, disk_gib_hour, snapshot_gib_month, egress_gib

## Things to know

- `cpuCount` and `memoryMB` are passed at create time. The docs mostly describe setting size when a template is built, so check the measured size.
- Disk is fixed by plan: 10 GiB on Hobby, 20 GiB on Pro.

## Sources, read 2026-12-25

- https://e2b.dev/pricing
- https://docs.e2b.dev/billing.md
- https://docs.e2b.dev/faq/calculate-sandbox-price.md
- https://e2b.dev/terms
- Published source of `e2b@2.68.0`

## Before trusting it

Run `bench conform e2b --live --budget 1` and compare the measured size with the size sold.
