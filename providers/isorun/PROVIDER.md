# Isorun

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: isorun@1.0.3
- Keys: `ISORUN_API_KEY`
- Terms: performance_confidentiality, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: snapshot_gib_month

## Things to know

- Sandboxes have no name or label. Cleanup relies on our ledger and the auto-destroy timer.
- The 2 vCPU / 4 GiB pair comes from the docs' size list.
- The SDK can use HTTP/3 through a native module, which our request counter cannot see.

## Sources, read 2026-12-25

- https://isorun-docs.pages.dev/getting-started/pricing
- https://isorun-docs.pages.dev/api-reference
- https://isorun-landing.pages.dev/terms
- https://isorun-landing.pages.dev/aup
- Published source of `isorun@1.0.3`

## Before trusting it

Run `bench conform isorun --live --budget 1` and compare the measured size with the size sold.
