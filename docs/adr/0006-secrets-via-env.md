# 0006. Secrets reach the process only through the environment

- Status: accepted
- Date: 2026-12-08

## Context

The colonist needs a LiteLLM key and, when tracing is on, a tracing key. The config is a plain
ConfigMap: readable by anyone with namespace read access, printed by `config explain`, and copied
into logs and review diffs. A secret in that file would leak by design.

The process already reads `LITELLM_BASE_URL` and `LITELLM_API_KEY` from its environment, and every
capability can declare the environment variables it requires.

## Decision

Secrets reach the process only through environment variables:
- the Deployment loads `colonist-secrets` with `envFrom.secretRef`; the consumer SOPS-encrypts the
  Secret in its cluster repository;
- a capability declares secret names in its manifest (`secrets: ["LITELLM_API_KEY"]`), never
  values; composition fails before listening when a declared variable is empty;
- tracing requires both `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY`, so a half-configuration
  cannot silently disable export;
- config interpolation exists for non-secret values. `config explain` masks any interpolated field
  as `***`, but that is a log safeguard, not a secret store.

## Consequences

- Rotating a secret is a Secret change plus a pod restart; the runtime does not reload it.
- A missing secret is a boot error that names the variable, not a request-time 401.
- The image, the ConfigMap, and the repository contain no credential; the namespace and the Secret
  are the trust boundary.
- Capability authors must declare every secret they read, or the fail-closed check will not run.
