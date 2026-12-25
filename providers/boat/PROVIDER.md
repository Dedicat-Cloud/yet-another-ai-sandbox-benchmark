# Boat

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: @boatdev/sdk@1.17.0
- Keys: `BOAT_API_KEY`
- Terms: UNVERIFIED, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, egress_gib

## Things to know

- Boat has no pause. The adapter's pause is `stop`, which keeps the disk, so memory is declared as not kept.
- The vendor says a resume within about 10 minutes usually gets the same machine back with memory. That would show up as a pass in the survival fields.
- Commands are capped at 600 s, and files must be under `/home/user` or `/tmp`.
- Fork is documented but the adapter does not implement it yet.

## Sources, read 2026-12-25

- https://boat.dev/
- https://docs.boat.dev/faq
- https://docs.boat.dev/snapshots
- Published source of `@boatdev/sdk@1.17.0`

## Before trusting it

Run `bench conform boat --live --budget 1` and compare the measured size with the size sold.
