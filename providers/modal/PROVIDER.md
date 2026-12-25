# Modal Sandbox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: modal@0.12.1
- Keys: `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`
- Terms: none_found, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, vcpu_per_core, snapshot_gib_month

## Things to know

- Modal reserves physical cores. We request vCPU / 2 cores. **This ratio is our assumption.**
- Pause and resume are experimental in the SDK.
- There is no stock image, so stock means `ubuntu:24.04`. Pin it by digest before a published run.
- Filesystem snapshots become images with no name we can list.

## Sources, read 2026-12-25

- https://modal.com/pricing
- https://modal.com/docs/guide/sandbox-resources
- https://modal.com/legal/terms
- Published source of `modal@0.12.1`

## Before trusting it

Run `bench conform modal --live --budget 1` and compare the measured size with the size sold.
