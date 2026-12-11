# Architecture decision records

Each record states one decision behind the colonist runtime, with the context that forced it and
the cost it accepts. They describe the v0.1 contract; a new decision supersedes one rather than
rewriting it.
- [0001: one image instead of per-agent images](0001-single-image.md)
- [0002: a config file in a ConfigMap instead of a CRD](0002-config-file.md)
- [0003: a static capability contract instead of dynamic plugin loading](0003-static-capabilities.md)
- [0004: the agent card is derived from config](0004-card-from-config.md)
- [0005: peers are reached only through LiteLLM](0005-peers-through-litellm.md) (superseded by 0011)
- [0006: secrets reach the process only through the environment](0006-secrets-via-env.md)
- [0007: egress is derived from capability manifests](0007-egress-from-manifests.md)
- [0008: model identity lives in config](0008-model-identity.md)
- [0009: the system prompt is an image-owned base plus an operator overlay](0009-prompt-layers.md)
- [0010: colonists run in an OpenShell sandbox with brokered credentials](0010-openshell-sandbox.md)
- [0011: peers are discovered in code and called through a model tool](0011-peer-discovery-and-model-tool.md)
