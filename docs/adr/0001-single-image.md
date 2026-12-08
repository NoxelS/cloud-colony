# 0001. One image for every colonist, not one image per agent

- Status: accepted
- Date: 2026-12-08

## Context

Before this milestone each agent had its own build and image. `src/agents/hello-world` had its own
Dockerfile, CI published it as `cloud-colony-hello-world`, the runtime discovered agents through a
`list-agents` call, and the model alias `qwen3.8-27b` was compiled into the image. Adding an agent
meant copying a directory, a Dockerfile, a CI entry, and a model constant. Those copies drifted.

The milestone's goal is a colonist whose identity and behaviour come from a mounted config. An
image that contains a config, a name, or a model cannot do that: the artifact would still be the
agent.

## Decision

Ship one image, `ghcr.io/noxels/cloud-colony-colonist`, built from
`src/agents/colonist/Dockerfile`. It contains the shared runtime and one thin entrypoint. The
config supplies the identity, the model, the port, and the enabled capabilities. CI builds,
scans, and publishes exactly that image; there is no per-agent build matrix and no runtime
discovery of agents.

The previous names survive only in this record as history. `cloud-colony-hello-world`,
`src/agents/hello-world`, `list-agents`, and `qwen3.8-27b` no longer exist in the repository.

## Consequences

- Adding a colonist is a config file, an image digest, and a Deployment, not a code change.
- The image tag says nothing about which colonist runs; telemetry and the card take the name from
  `metadata.id`, and the Deployment labels identify the instance.
- A runtime change reaches every colonist at once. That is acceptable while there is one behaviour;
  if colonists need divergent code, a capability is the seam, not a new image.
- One image means one vulnerability surface and one release to review.
