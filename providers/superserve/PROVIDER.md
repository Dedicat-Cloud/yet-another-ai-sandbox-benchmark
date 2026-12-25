# Superserve Sandbox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: @superserve/sdk@0.15.0
- Keys: `SUPERSERVE_API_KEY`
- Terms: none_found_partial_read, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, egress_gib

## Things to know

- `superserve/base` is taken to be 2 vCPU / 4 GiB / 8 GiB, from ComputeSDK's published adapter. Its disk is below the 10 GiB target.
- The timeout pauses the sandbox, and auto-delete then removes it.

## Sources, read 2026-12-25

- https://www.superserve.ai/pricing/
- https://www.superserve.ai/terms-of-service/
- https://docs.computesdk.com/providers/superserve.md
- Published source of `@superserve/sdk@0.15.0`

## Before trusting it

Run `bench conform superserve --live --budget 1` and compare the measured size with the size sold.
