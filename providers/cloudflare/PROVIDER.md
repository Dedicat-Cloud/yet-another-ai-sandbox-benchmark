# Cloudflare Sandbox

**Status: UNVERIFIED.** Written from the vendor's docs and SDK source on 2026-12-25. It has never run against the live service.

- SDK: HTTP bridge Worker (Sandbox SDK 0.x), deployed by the owner
- Keys: `CLOUDFLARE_SANDBOX_URL`, `CLOUDFLARE_SANDBOX_API_KEY`
- Terms: benchmark_publication_ban_in_enterprise_terms, cleared by the owner. See [docs/TERMS_REVIEW.md](../../docs/TERMS_REVIEW.md)
- Prices: [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). Not stated by the vendor: minimum_s, snapshot_gib_month

## Things to know

- **Setup needed:** deploy Cloudflare's own bridge Worker into your account, set its instance type to `standard-3` (2 vCPU / 8 GiB), and set `SANDBOX_API_KEY` on it. Steps: https://developers.cloudflare.com/sandbox/sdk/bridge/
- Put its address in `CLOUDFLARE_SANDBOX_URL` and that key in `CLOUDFLARE_SANDBOX_API_KEY`. The benchmark never needs your Cloudflare account token.
- The bridge belongs to Sandbox SDK 0.x, and Cloudflare steers new apps to a newer product.
- The bridge cannot list sandboxes. If a create never answers, only its sleep timer ends it.
- Size is whatever the Worker was deployed with, so check the measured size.

## Sources, read 2026-12-25

- https://developers.cloudflare.com/sandbox/sdk/bridge/http-api/
- https://developers.cloudflare.com/containers/platform/pricing/
- https://developers.cloudflare.com/containers/platform/limits/
- https://www.cloudflare.com/enterpriseterms/
- https://developers.cloudflare.com/sandbox/platform/pricing/index.md
- Published source of `HTTP bridge Worker (Sandbox SDK 0.x), deployed by the owner`

## Before trusting it

Run `bench conform cloudflare --live --budget 1` and compare the measured size with the size sold.
