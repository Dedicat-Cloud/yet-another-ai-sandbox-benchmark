# What this benchmark cannot tell you

- **Nothing about real products yet.** No adapter has run live. Every number so far is simulated.
- **Whether a start was cold.** Provider caches are invisible from outside.
- **How an LLM would do.** Tasks replay fixed tool calls. They measure the machine, not the model.
- **Security.** Isolation is reported as the vendor documents it. We do not test it.
- **Equal hardware.** Some providers do not sell 2 vCPU / 4 GB. They run on a larger size, which can help speed and hurt cost.
- **Your region, account or workload.** Results come from the controller's location, on ordinary accounts, for the tasks listed.
- **Exact bills.** Costs are estimates from list prices until they are compared with real invoices.
- **Hidden retries everywhere.** Isorun's HTTP/3 transport is invisible to our counter, and gRPC retries may be.
- **Leaks at two providers.** Cloudflare's bridge and Isorun cannot list sandboxes by name. If a create never answers there, only the provider's own timer ends that sandbox.
- **What self-hosting really takes.** The bare-metal comparison leaves out failover, hardening and, unless you add it, your time.
- **Agent tasks at scale.** The fixture repos are small and written for this project.
