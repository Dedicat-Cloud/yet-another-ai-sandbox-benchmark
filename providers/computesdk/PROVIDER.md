# Providers through ComputeSDK

**Status: all 11 passed `bench conform` live on 2026-12-27. The direct adapters for the same providers are still UNVERIFIED.**

One adapter reaches 11 providers with one key: `computesdk-archil`, `-beam`, `-boat`, `-daytona`, `-e2b`, `-freestyle`, `-groundbox`, `-microsandbox`, `-modal`, `-superserve` and `-vercel`.

- SDK: computesdk@4.2.1
- Keys: `COMPUTE_API_KEY`
- Prices: each provider's own list price, in [pricing/2026-12-25.yaml](../../pricing/2026-12-25.yaml). ComputeSDK's hourly rates matched them on 2026-12-27; its fee is 5% when buying credit, and is left out. Vercel is the exception: ComputeSDK charges for reserved CPU, Vercel for active CPU, and we use Vercel's. ComputeSDK credit pays, never your own provider keys

**Do not compare these with the direct adapters as if they were the same thing.** Every request passes through ComputeSDK's gateway, which adds time. It also chooses the image, the region and the account.

## Things to know

Found by testing on 2026-12-27:

- Output is cut at 1 MiB per stream with no warning. The adapter treats that as a failure.
- A command that hits its time limit returns exit code 124, not an error. The adapter turns it into a timeout.
- After a resume, E2B refused commands for a moment. The adapter waits until one works, and that wait counts as resume time.
- After a resume on E2B, the file API sometimes writes as another user, who cannot replace a file that exists. The adapter gives every upload piece a new name. A leftover `.b64` file may stay in `/tmp`.
- On Freestyle, 2 of 6 large file writes failed with a bare HTTP 500. We cannot tell whose error it is. The adapter repeats a failed write once and logs it.
- The SDK's list shows only running sandboxes. The adapter also asks for paused ones and ones being created, so cleanup finds them.
- Modal takes about 33 seconds to confirm a delete. ComputeSDK charged for 7 of 39 seconds in our check, so that wait is not billed.
- ComputeSDK named the image for Daytona, Microsandbox and Modal only (`node:22`), and no region for anyone.
- Microsandbox gave a 4 GB disk, below the 10 GiB target.

From its docs and SDK source:

- **Paused time does not count towards the auto-stop.** If the harness dies while a sandbox is paused, only `bench reap` ends it.
- File writes carry text up to 4 MiB, so binary files go as base64 pieces.
- Pause support comes from ComputeSDK's dry run: Beam, Microsandbox and Modal cannot pause there. Bought directly, Modal pauses files only and calls it alpha, Microsandbox cloud can stop and start a sandbox and keep its files, and Beam pauses its VMs but not its sandboxes. Boat and Vercel keep files only.
- Freestyle is not sold below 4 vCPU / 8 GB there, so it runs on a larger size than the others.
- Superserve's 2 vCPU size has 8 GB of disk, below the 10 GiB target.

## Sources, read 2026-12-27

- https://docs.computesdk.com/platform/api-reference.md
- https://docs.computesdk.com/interfaces/sdk/errors.md
- https://platform.computesdk.com/api/v1/sandboxes/pricing
- https://www.computesdk.com/terms
- Published source of `computesdk@4.2.1`

## Before trusting it

Run `bench conform computesdk-<provider> --live --budget 1` and compare the measured size with the size sold.
