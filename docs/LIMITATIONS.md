# What this benchmark cannot tell you

- **Much about real products yet.** Only the 11 `computesdk-*` providers have run live, on one day and from one place.
- **Whether a start was cold.** Provider caches are invisible from outside.
- **How an LLM would do.** Tasks replay fixed tool calls. They measure the machine, not the model.
- **Security.** The `isolation` suite checks for plain leaks between two of our own sandboxes and after a delete. It attempts no escape and proves no boundary. Outbound rules are not tested.
- **What a `computesdk-*` provider is like directly.** Those requests pass through ComputeSDK's gateway, which adds time, and use its images and accounts. Compare them only with each other.
- **Memory type and real drive.** Sandboxes are not shown either. Reports list the CPU, memory size, disk size and file system they do show.
- **Equal hardware.** Some providers do not sell 2 vCPU / 4 GB. They run on a larger size, which can help speed and hurt cost.
- **Your region, account or workload.** Results come from the controller's location, on ordinary accounts, for the tasks listed.
- **Exact bills.** Costs are estimates from list prices until they are compared with real invoices.
- **Hidden retries everywhere.** Isorun's HTTP/3 transport is invisible to our counter, and gRPC retries may be.
- **Leaks at two providers.** Cloudflare's bridge and Isorun cannot list sandboxes by name. If a create never answers there, only the provider's own timer ends that sandbox.
- **What self-hosting really takes.** The bare-metal comparison leaves out failover, hardening and, unless you add it, your time.
- **Agent tasks at scale.** The fixture repos are small and written for this project.
