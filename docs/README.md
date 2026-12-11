# Documentation

This directory describes the colonist runtime as it exists in this repository. The code is the
source of truth: when a document and the code disagree, the code wins and the document is a bug.
Every relative link here is checked by `pnpm check:docs`.

| Document                             | What it covers                                                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| [architecture](architecture.md)      | The three layers, the boot sequence, what fail closed means, and the boundary between this repository and a cluster. |
| [config](config.md)                  | Every field of the `cloud-colony/v1` config, environment interpolation and precedence, and the config CLI.           |
| [capabilities](capabilities.md)      | How to add a capability, what it must declare, and why an unimplemented capability fails closed.                     |
| [deployment](deployment.md)          | The Kubernetes shape, the LiteLLM gateway contract, secrets, egress policy, and a worked example.                    |
| [sandbox](sandbox.md)                | The OpenShell sandbox contract, the one setup command, credential brokering, A2A ingress, and its limits.            |
| [deploy/README](../deploy/README.md) | The full manifests and every change a consumer makes in its cluster repository.                                      |
| [decisions](adr/README.md)           | The architecture decision records listed below.                                                                      |

## Decision records

- [0001: one image instead of per-agent images](adr/0001-single-image.md)
- [0002: a config file in a ConfigMap instead of a CRD](adr/0002-config-file.md)
- [0003: a static capability contract instead of dynamic plugin loading](adr/0003-static-capabilities.md)
- [0004: the agent card is derived from config](adr/0004-card-from-config.md)
- [0005: peers are reached only through LiteLLM](adr/0005-peers-through-litellm.md) (superseded by 0011)
- [0006: secrets reach the process only through the environment](adr/0006-secrets-via-env.md)
- [0007: egress is derived from capability manifests](adr/0007-egress-from-manifests.md)
- [0008: model identity lives in config](adr/0008-model-identity.md)
- [0009: the system prompt is an image-owned base plus an operator overlay](adr/0009-prompt-layers.md)
- [0010: colonists run in an OpenShell sandbox with brokered credentials](adr/0010-openshell-sandbox.md)
- [0011: peers are discovered in code and called through a model tool](adr/0011-peer-discovery-and-model-tool.md)

## Conventions

- Run every command from the repository root, with the Node version in [`.node-version`](../.node-version)
  and the pnpm version in [`package.json`](../package.json).
- Development-only credentials live in `.env`; production credentials are injected by the cluster.
  See [config](config.md) for the environment contract.
- The single image and the Kustomize base are described in [deployment](deployment.md). Nothing in
  this repository contacts a cluster.
