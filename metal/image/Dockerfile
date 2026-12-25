# Guest image for the self-hosted Firecracker microVMs. It holds the tools the agent tasks need, so a task
# never waits for apt. build-image.sh records the resolved digest of the base image.
ARG BASE=ubuntu:24.04
FROM ${BASE}
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends ca-certificates git nodejs npm python3 python3-venv postgresql iproute2 procps \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*
