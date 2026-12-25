# InstaBox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: @insforge/instabox-sdk@0.11.0
- Keys: `INSTABOX_API_KEY`
- Terms: UNVERIFIED, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, paused, snapshot_gib_month

## Things to know

- The SDK README says the hosted API always gives 4 vCPU / 8 GiB. The pricing page lists 2 / 4 on paid plans. We use 4 / 8 and label it.
- The create deadline stops a machine but does not delete it, so a killed run needs `bench reap`.
- Idle machines pause after 30 minutes by default.

## Sources, read 2026-12-25

- https://instabox.sh/pricing
- https://instabox.sh/docs/account/limits
- https://instabox.sh/docs/sdk
- https://instabox.sh/docs/api-reference/machines/get-a-sandbox
- Published source of `@insforge/instabox-sdk@0.11.0`

## Before trusting it

Run `bench conform instabox --live --budget 1` and compare the measured size with the size sold.
