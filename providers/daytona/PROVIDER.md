# Daytona Sandbox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: @daytona/sdk@2.19.0
- Keys: `DAYTONA_API_KEY`
- Terms: competitor_clause, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, disk_included_gib, snapshot_gib_month, egress_gib

## Things to know

- Uses the v2 client. The older 0.x API is a different product surface.
- Created with `persistent: true`, because pause requires it.
- `/tmp/yaasb` is the working directory. Check that it survives a pause.

## Sources, read 2026-12-25

- https://www.daytona.io/pricing
- https://www.daytona.io/docs/en/billing
- https://www.daytona.io/docs/en/limits
- https://www.daytona.io/terms-of-service
- Published source of `@daytona/sdk@2.19.0`

## Before trusting it

Run `bench conform daytona --live --budget 1` and compare the measured size with the size sold.
