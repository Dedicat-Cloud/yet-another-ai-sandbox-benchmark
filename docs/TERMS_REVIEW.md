# Terms-of-service flags

Read 2026-12-25 for clauses on benchmarking, performance testing, competitive use and publishing results. This is a reading aid, not legal advice. The owner sells dedicated servers through DEDICAT, so "competitive use" clauses matter more than usual here.

| Provider | Flag | What the terms say | Source |
|---|---|---|---|
| Cloudflare | **Cleared by the owner** | The *Enterprise* agreement s2.3(k) bars customers to "perform or publish any performance or benchmark tests or analyses relating to the Service, other than solely for Customer's internal use". The self-serve terms, which an ordinary paid account would accept, **were not read** | [Enterprise terms](https://www.cloudflare.com/enterpriseterms/) |
| Vercel | **Cleared by the owner** | s17.1 lists "non-public information regarding features, functionality and performance of the Services" as Vercel's proprietary information. Our own measurements may count as independently developed; get a view on that before publishing | [Terms](https://vercel.com/legal/terms), updated 2026-10-19 |
| Isorun | **Cleared by the owner** | s8 lists "performance characteristics" as confidential information. AUP s1 also bars sandboxes made only to consume resources | [Terms](https://isorun-landing.pages.dev/terms), updated 2026-04-07 |
| E2B | **Ask first (competitor clause)** | No benchmark clause. "Prohibited Conduct" bars using the site "in any manner directly or indirectly competitive with any business of the Company" | [Terms](https://e2b.dev/terms), modified 2024-12-04 |
| Daytona | **Ask first (competitor clause)** | No benchmark clause. s7 bars access "for the purpose of building, promoting, or otherwise in relation to a competitive product or service" | [Terms](https://www.daytona.io/terms-of-service), updated 2025-08-22 |
| Modal | None found | No benchmark or publishing clause found | [Terms](https://modal.com/legal/terms), effective May 2026 |
| Superserve | None found so far | Sections 12 to 16 were not read in full | [Terms](https://www.superserve.ai/terms-of-service/), updated 2026-08-19 |
| Boat | **UNVERIFIED** | Terms not found on the pages read | |
| InstaBox | **UNVERIFIED** | Terms not found on the pages read | |
| Freestyle | **UNVERIFIED** | Only a privacy policy link was found | |
| All Priority 2 providers | **UNVERIFIED** | Not read | |

**Rule in code:** `bench` refuses a live run for a provider whose `terms.cleared` in `providers.yaml` is false, unless `--accept-terms-risk <provider>` is given. On 2026-12-25 the owner said he has permission from Vercel, Cloudflare and Isorun, so those three are cleared. Keep the written permissions on file: vendors will ask, and the terms quoted above still apply to anyone else who reruns this. Every other provider still needs the flag.
