# Deploying a colonist

This directory is the artifact a cluster repo consumes. It is a Kustomize base, not a running
deployment: nothing in this repository talks to a cluster, and the consumer decides how Flux
points at it. See [Flux wiring](#flux-wiring) below for what a consumer must add.

## What the consumer must supply

Three things change in the consumer's cluster repo when a colonist is onboarded. Everything else
— namespace, name prefix, probes, grace period, policy shape — comes from the manifests in this
directory.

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

The digest lives in `deploy/kustomize/colonist/deployment.yaml` and is copied into the consumer's
Deployment. Find it in the `Publish colonist image` workflow summary on `main`
(`Published ghcr.io/noxels/cloud-colony-colonist@sha256:…`).

### 2. ConfigMap content

The colonist config is a content-hashed ConfigMap produced by Kustomize `configMapGenerator` from
`colonist.yaml`. The hash is deliberate: the runtime reads its config only at startup, so a fixed
ConfigMap name would leave the old config running after a Flux update. A change to `colonist.yaml`
produces a new ConfigMap name, which rolls the pods.

Keep `server.baseUrl` pointed at the Service origin. The rendered Service name is
`colonist-colonist` (the `colonist-` name prefix applied to the base name `colonist`), so the
advertised origin uses that hostname.

Before:

```yaml
# colonist.yaml
server:
  port: 8080
```

After:

```yaml
# colonist.yaml
server:
  port: 8080
  baseUrl: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
```

### Optional operator prompt

`prompt.file` resolves against the mounted config's directory. Mount a separate read-only
ConfigMap at `/etc/colonist/prompts` and name the overlay relative to the config:

```yaml
# colonist.yaml
prompt:
  file: prompts/roleplay.md
  maxBytes: 32768
  refreshSeconds: 0
```

The prompt is appended after the image-owned base and never replaces it. A missing or invalid
file fails boot before the listener opens. Keep the prompt in its own content-hashed ConfigMap so
persona edits roll the pod without changing the colonist config hash. With `refreshSeconds: 0`,
mount changes are picked up on restart; a positive interval re-reads the mounted file.

### 3. SOPS-managed secrets

The Deployment reads secrets through `envFrom`/`secretRef` (`colonist-secrets`). The consumer keeps
the values SOPS-encrypted; the manifests only reference the Secret name. Required keys:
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
  LENS_OTLP_ENDPOINT: <the Lens OTLP endpoint, for example http://lens.lens.svc.cluster.local:4318/v1/traces>
  LITELLM_TRACING_KEY: <tracing key>
```

## Colonist sessions

Sessions are stateless unless enabled in the mounted `colonist.yaml`. The base includes a
`colonist-sessions` 1Gi claim and mounts it read-write at `/var/lib/colonist`; enable the feature
by setting:

```yaml
sessions:
  storage:
    kind: sqlite
    path: /var/lib/colonist/sessions.sqlite
```

The database path must be absolute, and its parent directory must exist and be writable. The
Deployment keeps the root filesystem read-only, sets `fsGroup: 1000`, and uses one replica with
`Recreate` so an old pod exits before its replacement opens the database.

The claim omits `storageClassName` and uses the cluster default. That default must be a CSI
StorageClass supporting `ReadWriteOncePod` (RWOP); if it is not, set a compatible CSI class on the
claim in an overlay **before the first deployment**. RWOP restricts the claim to one pod, while
`Recreate` prevents rollout overlap. Use a distinct claim per colonist. A multi-instance overlay
with its own `namePrefix` creates a separately named claim; never point two colonists at one
database file.

The claim name is stable across image and ConfigMap changes, so keep it when redeploying. This
repository's Flux example uses `prune: true`: removing the PVC from the rendered resources (or
deleting the claim directly) can delete the claim, and the storage provisioner's reclaim policy
determines whether its data is retained or deleted. A `Delete` reclaim policy may permanently
delete the sessions; back up or deliberately retain the claim before removing it.

The local client can reattach to a task after a restart and reply to a completed task:

```sh
pnpm a2a:client <agent-base-url> [--stream] [--resume <task-id>]
```

Non-streaming remains the default. `--stream` opts into live task/artifact updates when the returned
AgentCard advertises streaming; flags can appear in either order. If the card does not advertise
streaming, the client uses the existing send/poll path. Once a streamed send starts, the client does
not retry it as a second non-streaming send. Progress is written to stderr and text arrives on stdout
without inserted separators; successful output ends with a newline, while failures or prematurely
closed streams exit nonzero in piped mode. In the interactive client, `/reply <text>` is available
only for a completed durable task or one loaded with `--resume`; `/quit` exits. Plain text continues
the current conversation without an explicit reply reference. For manual runs, use one process per
absolute database file. SQLite write serialization is not scheduler ownership; its WAL/SHM sidecars
also need the same writable directory.

## LiteLLM side of the contract

The colonist serves its own A2A card at `/.well-known/agent-card.json`, derived from the mounted
config; that served card is the source of truth. LiteLLM does not fetch it. In LiteLLM 1.110.x the
proxy reads the configured `agent_card_params` entry and serves those fields verbatim, so a
URL-only entry registers but serves a card that is just that URL. The `proxy_config.agents` entry
must therefore carry the card fields, generated from the served card at deploy time (fetch
`/.well-known/agent-card.json` and write its fields into `agent_card_params`), and be regenerated
whenever the colonist card changes. Keep `capabilities.streaming: false` as a compatibility override
until that particular proxy/ingress path has been verified live. See
[`docs/deployment.md`](../docs/deployment.md) for the full rationale and the golden card
(`tests/contract/card.golden.json`) for the reference values.

What the proxy rewrites versus passes through (`a2a_endpoints.py:get_agent_card`,
`agent_card.py:point_agent_card_at_proxy`, `version_convert.py:normalize_agent_card`):
- It reads `agent_card_params` directly and 404s when that entry is empty; it never fetches the
  colonist's card.
- The invocation path (`a2a_endpoints.py`, the `message/send` handler) reads
  `agent_card_params["url"]` to locate the upstream backend, so the entry MUST carry a top-level
  `url` pointing at the colonist. The served card rewrites that `url` to the proxy URL before
  returning it, so the colonist origin is not leaked to A2A callers.
- `point_agent_card_at_proxy` sets the top-level `url` to the proxy URL and rewrites
  `supportedInterfaces[0].url` to the proxy URL, keeping any further interface entries. An A2A 1.0
  client reads its transport from `supportedInterfaces`, so the entry must carry that field; the
  colonist's served card supplies it.
- `normalize_agent_card` converts the wire version to the served one, which
  `_served_version` reads from `agent_card_params["protocolVersion"]`.

The operator adjusts two things by hand: the top-level `url` (the colonist's in-cluster origin,
which the proxy rewrites on the way out) and `protocolVersion`. Every other field is copied from
the served card.

The colonist's own card advertises streaming; the `false` flag in the example is only the proxy
compatibility override. LiteLLM v1.110.0 source dispatches `SendStreamingMessage` through its
`message/stream` compatibility path and wraps upstream output in SSE
([`a2a_endpoints.py`](https://github.com/BerriAI/litellm/blob/v1.110.0/litellm/proxy/agent_endpoints/a2a_endpoints.py)).
This static source behavior does not show whether the deployed proxy and ingress pass events through
without buffering. **That path is not verified live**; retain `false` until an authorized A2A probe
shows progress and artifact frames arriving before terminal completion. The Python chat script uses
streaming only when the selected proxy card advertises it, displays live artifact updates in grey,
and does not retry a failed stream as a second send.

If a colonist uses `prompt.litellm`, it reads `GET /prompts/{promptId}` at the proxy root with the
same `LITELLM_API_KEY`. Pinned LiteLLM 1.110.x requires proxy-admin view for that endpoint; a key
with only `metadata.prompts` is rejected with 403. Prompt reads add no egress beyond LiteLLM.
Change the prompt version or environment in the colonist config, not in this agent entry.

The entry for this colonist, with the field values taken from the served card:

```yaml
agents:
  - agent_name: colonist
    agent_card_params:
      # Top-level url: the colonist origin the proxy invokes and rewrites on the way out.
      url: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
      name: Colonist
      description: Returns a model-generated greeting.
      protocolVersion: "1.0"
      version: "0.0.0"
      capabilities:
        # Compatibility override: keep false until this proxy/ingress path is verified live.
        streaming: false
      defaultInputModes: [text/plain]
      defaultOutputModes: [text/plain]
      skills:
        - id: colonist
          name: Colonist
          description: Returns a model-generated greeting.
          tags: []
          examples: []
      # Transport for A2A 1.0 clients; the proxy rewrites supportedInterfaces[0].url.
      supportedInterfaces:
        - url: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
          protocolBinding: JSONRPC
          protocolVersion: "1.0"
```

## Reciprocal network policies

The colonist policy in this directory only governs the colonist's own endpoints. Cilium policies
are additive and the LiteLLM and Lens policies in the consumer's cluster repo allow traffic only
from the previous per-agent workload, so a new `colonist-*` pod cannot exchange requests or
export traces until the consumer adds matching rules. The exact edits, by selector and port:

### `infrastructure/litellm/network-policy.yaml`

Add a colonist ingress rule so LiteLLM can reach the A2A endpoint, and a colonist egress rule so
the colonist can reach LiteLLM. Both mirror the existing per-agent rules, selecting the
colonist pods by `app.kubernetes.io/name: colonist` and `app.kubernetes.io/instance: colonist` in
the `cloud-colony` namespace:

```yaml
# ingress: allow the colonist to reach LiteLLM on 4000
- fromEndpoints:
    - matchLabels:
        k8s:io.kubernetes.pod.namespace: cloud-colony
        k8s:app.kubernetes.io/name: colonist
        k8s:app.kubernetes.io/instance: colonist
  toPorts:
    - ports:
        - port: "4000"
          protocol: TCP
# egress: allow LiteLLM to reach the colonist on 8080
- toEndpoints:
    - matchLabels:
        k8s:io.kubernetes.pod.namespace: cloud-colony
        k8s:app.kubernetes.io/name: colonist
        k8s:app.kubernetes.io/instance: colonist
  toPorts:
    - ports:
        - port: "8080"
          protocol: TCP
```

### `infrastructure/lens/network-policy.yaml`

Add a colonist ingress rule so the colonist can export traces to Lens on 4318, mirroring the
existing per-agent rule:

```yaml
# ingress: allow the colonist to reach Lens on 4318
- fromEndpoints:
    - matchLabels:
        k8s:io.kubernetes.pod.namespace: cloud-colony
        k8s:app.kubernetes.io/name: colonist
        k8s:app.kubernetes.io/instance: colonist
  toPorts:
    - ports:
        - port: "4318"
          protocol: TCP
```

Without these edits the colonist boots but its model requests and trace exports are dropped by the
LiteLLM and Lens policies.

## Network policy

`networkpolicy.yaml` is a CiliumNetworkPolicy. It allows ingress on 8080 from LiteLLM's pods
(matched by `app.kubernetes.io/name: litellm` and `app.kubernetes.io/instance: litellm`, not the
whole `litellm` namespace) and `host`, and egress only to LiteLLM (4000), the in-cluster Lens
service (4318, when tracing is configured), and cluster DNS. There is no general internet egress.
The LiteLLM and Lens selectors match the consumer's real pod labels; adjust them if the consumer
runs those services under different names or labels.

A `prompt.url` adds the prompt host to egress. Add one rule for that exact host and port, for
example `toFQDNs.matchName: cloud.langfuse.com` on 443, or endpoint labels for a self-hosted
Langfuse. Never broaden the policy to `toEntities: world`; `pnpm colonist config explain` prints the
destination as `host:port`.

The LiteLLM registry and `auth: litellm` endpoints use the gateway rule and add no egress. A
`capabilities.peers.discovery.endpoints` entry is a direct A2A call, so each allowed endpoint adds
its own `host:port`; `pnpm colonist config explain` prints them. Add one narrow egress rule per
endpoint, and make the peer's own policy allow ingress from this colonist's instance label:

```yaml
# egress: allow this colonist to call a direct peer endpoint on 8080
- toEndpoints:
    - matchLabels:
        k8s:io.kubernetes.pod.namespace: cloud-colony
        k8s:app.kubernetes.io/name: colonist
        k8s:app.kubernetes.io/instance: researcher
  toPorts:
    - ports:
        - port: "8080"
          protocol: TCP
```

`auth: none` sends no authorization header and relies on that network boundary. Prefer
`auth: { bearerEnv: NAME }` when the peer must authenticate the caller; the token stays in the
caller's Secret, `config explain` prints only the variable name, and it is sent only to that
endpoint. The LiteLLM key is never sent to a direct endpoint.

## Running more than one colonist

The base ships one colonist instance: every resource is named `colonist` (rendered
`colonist-colonist` by the name prefix) and labelled `app.kubernetes.io/instance: colonist`. The
Deployment selector, the Service selector, and the policy endpoint selector all match that one
instance label, so they bind together and nothing else.

The name prefix differentiates resource _names_, not _labels_. Two instantiations of this base in
the same namespace would both carry `instance: colonist` and therefore share one Service selector
and one policy endpoint, cross-routing traffic between them. To run more than one colonist, give
each a distinct instance value and a distinct resource name. An overlay does three things: a
`labels:` transformer with `includeSelectors: true` rewrites the pod, Deployment, and Service
labels and selectors; a `namePrefix` keeps the resource names unique; and a `patches:` entry
rewrites the Cilium resource's `endpointSelector`, which the label transformer does not touch.
Without the patch the second instance runs outside its policy. The patch path escapes the slash in
the label key as `~1`, as JSON Pointer requires.

```yaml
# overlay/kustomization.yaml
resources:
  - ../../deploy/kustomize/colonist
namePrefix: researcher-
labels:
  - pairs:
      app.kubernetes.io/instance: researcher
    includeSelectors: true
patches:
  - target:
      kind: CiliumNetworkPolicy
    patch: |-
      - op: replace
        path: /spec/endpointSelector/matchLabels/app.kubernetes.io~1instance
        value: researcher
```

The reciprocal LiteLLM/Lens `fromEndpoints`/`toEndpoints` selectors in the consumer's cluster repo
must then name the same instance value (`researcher`), or the policy stops matching.

## Flux wiring

This repository does not deploy anything. A consumer that wants Flux to reconcile this base adds a
`GitRepository` pointing at this repository (or a mirror) and a `Kustomization` whose `path` is
`deploy/kustomize/colonist`. For example, alongside the consumer's existing per-component
Kustomizations:

```yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: colonist
  namespace: flux-system
spec:
  interval: 10m
  path: ./deploy/kustomize/colonist
  prune: true
  timeout: 5m
  sourceRef:
    kind: GitRepository
    name: <the repository that holds this base>
  decryption:
    provider: sops
    secretRef:
      name: sops-age
```

The `cloud-colony` namespace and the `colonist-secrets` Secret must exist before the Kustomization
reconciles; the base does not create them.

## Validating

`pnpm check:deploy` parses every manifest, asserts the contract from issue #11, and renders the
kustomize output through Docker. It fails on a broken manifest, for example a missing probe path,
an egress rule widened to a CIDR, a Service selector that drops the instance label, or a config
that stops advertising the rendered Service origin. It needs a Docker daemon, so it is a separate
gate from the daemon-free `pnpm check`.
