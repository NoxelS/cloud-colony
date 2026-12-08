# 0002. A config file in a ConfigMap instead of a CRD

- Status: accepted
- Date: 2026-12-08

## Context

A colonist needs a declarative description of its identity, model, server, and capabilities. Two
shapes were possible: a Kubernetes custom resource managed by an operator, or a plain YAML file
mounted into the process.

This repository has no cluster access and no operator. The consumer's Flux installation already
owns reconciliation. A CRD would mean a controller, a CRD versioning story, and an API server
dependency before a single colonist could start, while the actual content — a dozen fields — fits
in one file.

## Decision

The config is a YAML document with `apiVersion: cloud-colony/v1` and `kind: Colonist`, validated in
the process by a strict Zod schema. In the cluster it is a content-hashed ConfigMap generated from
`deploy/kustomize/colonist/colonist.yaml`. The process reads it at boot from
`COLONIST_CONFIG`/`--config` and never reloads it.

The hash is part of the design: a fixed ConfigMap name would leave the old config running after a
Flux update, because the runtime does not watch the file. A changed config produces a new name and
rolls the pods.

## Consequences

- Validation happens at boot and in CI (`pnpm colonist config check`), not at admission. A bad
  config becomes a crash-looping pod whose error line names the field, not a rejected `kubectl
  apply`.
- There is no status subresource, no `kubectl get colonists`, and no server-side defaulting.
- `config explain` is the introspection tool: it prints the resolved config, the enabled
  capabilities, the required secret names, and the required egress.
- The consumer's cluster repository stores plain YAML, so review and diffing work like every other
  manifest; secrets stay in a separate SOPS Secret.
