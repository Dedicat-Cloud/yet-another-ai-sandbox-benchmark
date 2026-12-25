# Vercel Sandbox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: @vercel/sandbox@5.4.1
- Keys: `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`
- Terms: performance_confidentiality, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: increment_s, minimum_s, plan

## Things to know

- Pause is `stop` on a persistent sandbox. It keeps files, not memory.
- Memory is 2 GB per vCPU, so 2 vCPU / 4 GB matches the main size.
- CPU is billed on active time. Cost uses CPU time read from inside the sandbox.

## Sources, read 2026-12-25

- https://vercel.com/docs/sandbox/pricing.md
- https://vercel.com/legal/terms
- Published source of `@vercel/sandbox@5.4.1`

## Before trusting it

Run `bench conform vercel --live --budget 1` and compare the measured size with the size sold.
