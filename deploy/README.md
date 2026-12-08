# Deploying a colonist

This directory is the artifact the owner's cluster repo (`sisyphus`) consumes. Flux deploys the
kustomize base under `kustomize/colonist/` as-is; nothing in this repository talks to sisyphus.

## What sisyphus must supply

Three things change in sisyphus when a colonist is onboarded. Everything else — namespace, name
prefix, probes, grace period, policy shape — comes from the manifests in this directory.

### 1. Image digest

The Deployment pins the published multi-platform image by digest. Bump the digest on every
published image; the tag form (`sha-<commit>`, semver) must never be used.

Before:

```yaml
image: ghcr.io/noxels/cloud-colony-colonist@sha256:<previous>
```

After:

```yaml
image: ghcr.io/noxels/cloud-colony-colonist@sha256:<new digest from the publish run>
```

The digest lives in `deploy/kustomize/colonist/deployment.yaml` and is copied into the sisyphus
Deployment. Find it in the `Publish colonist image` workflow summary on `main`
(`Published ghcr.io/noxels/cloud-colony-colonist@sha256:…`).

### 2. ConfigMap content

The ConfigMap carries the colonist config. Regenerate it from `configs/colonist.yaml` (or the
colonist's own config) and keep `server.baseUrl` pointed at the Service origin. The rendered
Service name is `colonist-colonist` (the `colonist-` name prefix applied to the base name
`colonist`), so the advertised origin uses that hostname:

Before:

```yaml
data:
  colonist.yaml: |
    apiVersion: cloud-colony/v1
    kind: Colonist
    metadata:
      id: colonist
      description: Returns a model-generated greeting.
    model:
      provider: litellm
      name: Qwen 3.8 27B
    server:
      port: 8080
```

After:

```yaml
data:
  colonist.yaml: |
    apiVersion: cloud-colony/v1
    kind: Colonist
    metadata:
      id: colonist
      description: Returns a model-generated greeting.
    model:
      provider: litellm
      name: Qwen 3.8 27B
    server:
      port: 8080
      baseUrl: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
```

### 3. SOPS-managed secrets

The Deployment reads secrets through `envFrom`/`secretRef` (`colonist-secrets`). sisyphus keeps the
values SOPS-encrypted; the manifests only reference the Secret name. Required keys:
- `LITELLM_API_KEY` — a dedicated model-scoped LiteLLM key. Required.
- `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY` — only when tracing is configured. Both must be
  set together or the colonist fails at boot.

Before (no secret exists):

```yaml
envFrom:
  - secretRef:
      name: colonist-secrets
```

After (SOPS-encrypted Secret, values omitted here):

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: colonist-secrets
  namespace: cloud-colony
stringData:
  LITELLM_API_KEY: <model-scoped key>
  LENS_OTLP_ENDPOINT: <the Lens OTLP endpoint, for example https://lens.example.test/v1/traces>
  LITELLM_TRACING_KEY: <tracing key>
```

## LiteLLM side of the contract

Since #8 the colonist serves its own A2A card at `/.well-known/agent-card.json`, derived from the
mounted config. The LiteLLM `proxy_config.agents` entry therefore needs only `agent_name` and
`agent_card_params.url`; the rest of the card is fetched from the colonist.

Before (full card duplicated in sisyphus):

```yaml
agents:
  - agent_name: colonist
    agent_card_params:
      name: Colonist
      description: Returns a model-generated greeting.
      url: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
      protocolVersion: "1.0"
      version: "1.0.0"
      capabilities:
        streaming: false
      defaultInputModes: [text/plain]
      defaultOutputModes: [text/plain]
      skills:
        - id: colonist
          name: Colonist
          description: Returns a model-generated greeting.
          tags: []
          examples: []
```

After:

```yaml
agents:
  - agent_name: colonist
    agent_card_params:
      url: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
```

## Network policy

`networkpolicy.yaml` is a CiliumNetworkPolicy. It allows ingress on 8080 from LiteLLM pods and
`host`, and egress only to LiteLLM (4000), Lens OTLP (4318, when tracing is configured), and
cluster DNS. There is no general internet egress. Two selectors are placeholders sisyphus must
confirm for its cluster: the LiteLLM namespace label (`io.kubernetes.pod.namespace: litellm`) and
the Lens OTLP hostname (`lens.example.test`, a `toFQDNs` rule). Adjust both if sisyphus runs
LiteLLM under a different namespace or label or points tracing at a different host.

## Validating

`pnpm check:deploy` (also part of `pnpm check`) parses every manifest, asserts the contract from
issue #11, and renders the kustomize output through Docker. It fails on a broken manifest, for
example a missing probe path or an extra egress port.
