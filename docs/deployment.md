# Deployment

This repository ships one image, a Kustomize base, and the OpenShell sandbox setup command. The
Kustomize base does not deploy anything itself and never talks to a cluster. [sandbox](sandbox.md)
is the required sandbox deployment path; this page remains the Deployment and rollback contract.
[`deploy/README.md`](../deploy/README.md) is the complete consumer guide: every edit, every
snippet, and the Flux wiring. This page is the shape and the contract behind it.

## What the base contains

[`deploy/kustomize/colonist/`](../deploy/kustomize/colonist/) renders four resources into the
`cloud-colony` namespace, with the `colonist-` name prefix applied:

| Resource              | Rendered name                     | Shape                                                                                     |
| --------------------- | --------------------------------- | ----------------------------------------------------------------------------------------- |
| `Deployment`          | `colonist-colonist`               | One replica, image pinned by digest, two HTTP probes, 620-second grace period.            |
| `Service`             | `colonist-colonist`               | `ClusterIP` on 8080, selector carries the instance label, never exposed.                  |
| `ConfigMap`           | `colonist-colonist-config-<hash>` | Generated from `colonist.yaml`; the hash makes a config change roll the pods.             |
| `CiliumNetworkPolicy` | `colonist-colonist`               | Ingress only from LiteLLM and host probes; egress only to LiteLLM, Lens, and cluster DNS. |

The Deployment:
- runs as `1000:1000` with `runAsNonRoot`, `seccompProfile: RuntimeDefault`, a read-only root
  filesystem, all capabilities dropped, `allowPrivilegeEscalation: false`, and no service-account
  token;
- requests 250m CPU / 128Mi and limits 1 CPU / 256Mi;
- sets `terminationGracePeriodSeconds: 620`, above the 610-second `runtime.shutdown.drainTimeoutMs`
  and the 600-second `runtime.stream.timeoutMs`; a consumer that lowers it below the drain can kill
  an in-flight model stream during rollout;
- mounts the ConfigMap read-only at `/etc/colonist` and sets `COLONIST_CONFIG=/etc/colonist/colonist.yaml`;
- optionally mounts an operator prompt read-only beside the config; see
  [Mounting an operator prompt](#mounting-an-operator-prompt);
- sets `LITELLM_BASE_URL=http://litellm.litellm.svc.cluster.local:4000/v1` and takes everything
  else secret from `envFrom.secretRef: colonist-secrets`;
- deliberately does not set `COLONIST_BASE_URL`. The advertised origin lives only in
  `server.baseUrl` inside the ConfigMap, so a config edit is the only way to change the published
  URL;
- probes `/healthz` (initial delay 5s, period 10s) and `/readyz` (initial delay 2s, period 5s).
  Neither calls the model. Peer discovery has a five-second budget so the listener opens inside the
  liveness window.

The ConfigMap is content-hashed on purpose: the runtime reads its config only at startup, so a
fixed name would leave the old config running after a Flux update.

## Mounting an operator prompt

`prompt.file` resolves against the directory of the mounted config file, so a prompt at
`/etc/colonist/prompts/roleplay.md` is named as `prompts/roleplay.md` in the ConfigMap:

```yaml
# colonist.yaml
prompt:
  file: prompts/roleplay.md
  maxBytes: 32768
  refreshSeconds: 0
```

Mount it from a second ConfigMap and keep the volume read-only. A separate ConfigMap keeps persona
edits out of the colonist config hash; the Deployment rolls only when the config itself changes.

```yaml
# kustomization.yaml
configMapGenerator:
  - name: colonist-prompt
    files:
      - prompts/roleplay.md
```

```yaml
# deployment.yaml (inside the colonist container)
volumeMounts:
  - name: prompt
    mountPath: /etc/colonist/prompts
    readOnly: true
volumes:
  - name: prompt
    configMap:
      name: colonist-prompt
```

A content-hashed prompt ConfigMap rolls the pod when the prompt changes. With
`refreshSeconds: 0`, a mounted update is not read until the next restart. A positive interval
re-reads the mount; Kubernetes updates a mounted ConfigMap asynchronously, so the refresh is the
eventual signal, not the immediate one. A failed read keeps the last known good prompt.

## What the consumer supplies

1. **The image digest.** Replace the pinned digest in the Deployment with the digest from the
   publish run. Never use a tag. Find it in the `Publish colonist image` workflow summary on
   `main`.
2. **The mounted config.** Keep `server.baseUrl` pointed at the rendered Service origin,
   `http://colonist-colonist.cloud-colony.svc.cluster.local:8080/`. The `colonist-` prefix plus the
   base name `colonist` produces that hostname.
3. **The Secret.** A SOPS-encrypted Secret named `colonist-secrets` with `LITELLM_API_KEY` and,
   when tracing is enabled, `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY`. The namespace and the
   Secret must exist before Flux reconciles the base.
4. **The reciprocal network rules.** The base only governs the colonist. The consumer's LiteLLM and
   Lens Cilium policies must allow the colonist as a source and destination; the exact blocks are
   in [`deploy/README.md`](../deploy/README.md#reciprocal-network-policies).
5. **The LiteLLM registration.** See the next section.

## Secrets

Secrets reach the process only through the environment ([ADR 0006](adr/0006-secrets-via-env.md)):
- The Deployment loads its Secret with `envFrom`; the image contains no credential and the
  ConfigMap contains no credential.
- `LITELLM_API_KEY` is required. Use a dedicated, model-scoped LiteLLM virtual key rather than a
  shared master key.
- Tracing is all-or-nothing: `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY` must be set together,
  or the colonist fails at boot. When set, spans are exported as service
  `cloud-colony-<metadata.id>`.
- The consumer keeps the values SOPS-encrypted in its cluster repository. Manifests here reference
  only the Secret name.
- `config explain` masks any value interpolated from the environment as `***`. That protects a
  terminal, not the cluster: do not put secrets in the ConfigMap in the first place.

## The LiteLLM gateway contract

The colonist serves its own card at `/.well-known/agent-card.json`, derived from the mounted
config. That served card is the source of truth. LiteLLM does not fetch it.

In LiteLLM 1.110.x:
- The registry loader skips any `proxy_config.agents` entry without `agent_card_params`. A bare
  top-level `url` never registers.
- The A2A invocation path reads `agent_card_params["url"]` to find the upstream backend. That value
  must be the colonist's in-cluster origin.
- The proxy serves the configured `agent_card_params` fields verbatim and makes no upstream request
  to fill them in. It rewrites only the URL: the top-level `url` and `supportedInterfaces[0].url`
  become the proxy URL, so A2A callers never see the colonist origin.
- `protocolVersion` in the entry selects the version the proxy serves.

Consequences:
- **Registration needs `agent_card_params`**, at minimum `agent_name` and
  `agent_card_params.url` for routing. Every field a caller reads from the proxy — name,
  description, version, modes, skills, capability flags, `supportedInterfaces` — is served from
  that entry, not from the colonist.
- **Generate the entry from the served card at deploy time.** Fetch
  `/.well-known/agent-card.json` and copy its fields into `agent_card_params`; set the top-level
  `url` to the in-cluster origin and keep `protocolVersion` at `"1.0"`. Keep the proxy's streaming
  flag at `false` as a compatibility override until that deployed path is verified live.
- **Regenerate when the card changes** — config edit, capability change, or image upgrade. The
  reference values are the committed golden card,
  [`tests/contract/card.golden.json`](../tests/contract/card.golden.json).
- The proxy rewrites the URL it serves, so a stale entry advertises a stale card even though the
  colonist itself is correct. This duplication is a LiteLLM 1.110.x limitation; drop it when an
  upgrade fetches the upstream card.

The colonist's own card advertises `capabilities.streaming: true`; the `false` value below is
deliberately a proxy-registration override, not the colonist's capability. LiteLLM v1.110.0 source
dispatches `SendStreamingMessage` through its `message/stream` compatibility path and wraps upstream
output in SSE ([`a2a_endpoints.py`](https://github.com/BerriAI/litellm/blob/v1.110.0/litellm/proxy/agent_endpoints/a2a_endpoints.py)).
That is static source inspection, not proof that a deployed proxy or ingress forwards events without
buffering. **The proxy/ingress path is not verified live**; keep the override until an authorized
end-to-end probe confirms progress and artifact frames arrive before terminal completion.

The entry shape:

```yaml
agents:
  - agent_name: colonist
    agent_card_params:
      # The in-cluster origin the proxy invokes and rewrites on the way out.
      url: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
      name: Colonist
      description: Returns a model-generated greeting.
      protocolVersion: "1.0"
      version: "0.0.0"
      capabilities:
        # Compatibility override: do not advertise streaming until the deployed path is verified live.
        streaming: false
      defaultInputModes: [text/plain]
      defaultOutputModes: [text/plain]
      skills:
        - id: colonist
          name: Colonist
          description: Returns a model-generated greeting.
          tags: []
          examples: []
      # A2A 1.0 clients read their transport from here; the proxy rewrites index 0.
      supportedInterfaces:
        - url: http://colonist-colonist.cloud-colony.svc.cluster.local:8080/
          protocolBinding: JSONRPC
          protocolVersion: "1.0"
```

Verify through the gateway: `GET /v1/agents` lists the colonist, `GET
/a2a/colonist/.well-known/agent-card.json` returns the proxy copy, a permitted key receives a
greeting, and a key without the colonist grant is denied.

### The prompt hub

A `prompt.litellm` source reads `GET /prompts/{promptId}` from the same proxy root. The runtime
derives the origin from `LITELLM_BASE_URL`, so there is no second address and no new egress rule:
the baseline LiteLLM rule already covers prompt reads. `version` is the proxy's `.vN` prompt-id
suffix and `environment` is a query parameter; change either in the ConfigMap to roll the overlay.
In pinned LiteLLM 1.110.x the endpoint is admin-gated. A key that only carries
`metadata.prompts` receives HTTP 403, so grant the colonist's key the view the proxy requires or use
the file or Langfuse source.

`capabilities.peers` reads the LiteLLM agent registry at `GET /v1/agents` with the same key. The
proxy returns only the agents granted to that key, so grant the colonist's agent entries before
relying on registry discovery; an empty response is reported at boot as a possible missing grant.
An explicit `discovery.endpoints` entry does not need a registry grant.

The reference config asks for `contextWindow`, `maxTokens`, and `reasoning` as `auto`, which reads
`GET /model/info` on the same admin-gated proxy. Without that view the lookup fails with HTTP 403 and
boot stops; either grant the view or replace the `auto` limits with literals.

## Egress policy

The network policy is static and mirrors what capabilities can need
([ADR 0007](adr/0007-egress-from-manifests.md)):
- `LITELLM_BASE_URL` traffic to the LiteLLM pods on TCP 4000 is baseline and always allowed.
- Peer calls through the LiteLLM registry and `auth: litellm` endpoints use the gateway origin, so
  they add no egress. Only a `gatewayBaseUrl` override adds a destination.
- `capabilities.peers.discovery.endpoints` with `auth: none` or a `bearerEnv` token call the
  endpoint directly. Each allowed endpoint adds its own `host:port` to the capability egress, and
  `pnpm colonist config explain` prints those destinations. A direct endpoint is not reachable
  until the consumer adds the matching Cilium egress rule; the base policy does not grant it.
- Lens on TCP 4318 is allowed for trace export; DNS to the cluster resolver on 53.
- There is no general internet egress. A destination only LiteLLM knows about is reached by
  LiteLLM, not by the colonist.
- A `prompt.url` source adds exactly its own origin. With Langfuse Cloud, add one Cilium rule for
  that hostname on 443; do not widen the base policy to `toEntities: world` or a general FQDN
  wildcard. `config explain` prints the same destination as `host:port`.

For a direct peer endpoint at `http://researcher-colonist.cloud-colony.svc.cluster.local:8080`,
the cluster policy gains the destination endpoint. The colonist's own policy is selected by
`app.kubernetes.io/instance: colonist`, and the peer's policy must allow ingress from that label on
its A2A port:

```yaml
egress:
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

A direct endpoint with `auth: none` sends no authorization header and relies on that network
boundary, exactly as the colonist's own private listener does. Prefer `auth: { bearerEnv: NAME }`
with a per-endpoint token when both sides must authenticate: the variable is read from the process
environment, `config explain` prints its name and never its value, and the token is sent only to
that endpoint. The LiteLLM key is never sent to a direct endpoint.

For a Langfuse prompt source at `https://cloud.langfuse.com`, the colonist policy gains one narrow
egress rule and the DNS visibility that an FQDN destination requires:

```yaml
egress:
  - toFQDNs:
      - matchName: cloud.langfuse.com
    toPorts:
      - ports:
          - port: "443"
            protocol: TCP
```

The cluster's DNS proxy or Cilium FQDN cache must be allowed to resolve that name. A self-hosted
Langfuse is selected by endpoint labels like the LiteLLM rule instead of `toFQDNs`. In both cases
the rule is specific to the configured prompt host, not general internet access. `config explain`
prints `Prompt egress: cloud.langfuse.com:443.` for the snippet above.

When a capability declares new egress (a future memory or MCP backend), the consumer must add the
matching Cilium rule. The manifests are hand-written; nothing generates them from the capability
registry yet. `pnpm check:deploy` asserts the shipped set exactly, so widening it is a deliberate,
reviewed change and not an accident.

## Worked example: `colonist-researcher`

The base ships one instance, labelled `app.kubernetes.io/instance: colonist`. A second colonist in
the same namespace needs a distinct instance label, its own config, its own Secret, and a LiteLLM
entry.

```yaml
# researcher/kustomization.yaml
resources:
  - ../../deploy/kustomize/colonist
namePrefix: researcher-
labels:
  - pairs:
      app.kubernetes.io/instance: researcher
    includeSelectors: true
configMapGenerator:
  - name: colonist-config
    behavior: replace
    files:
      - colonist.yaml
patches:
  - target:
      kind: Deployment
    patch: |-
      - op: replace
        path: /spec/template/spec/containers/0/envFrom/0/secretRef/name
        value: researcher-secrets
  - target:
      kind: CiliumNetworkPolicy
    patch: |-
      - op: replace
        path: /spec/endpointSelector/matchLabels/app.kubernetes.io~1instance
        value: researcher
```

The overlay needs its own `researcher/colonist.yaml`:

```yaml
apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: researcher
  description: Consults allowlisted peers.
model:
  provider: litellm
  id: qwen4-35b-a3b
server:
  port: 8080
  baseUrl: http://researcher-colonist-colonist.cloud-colony.svc.cluster.local:8080/
```

Why each part is needed:
- `configMapGenerator ... behavior: replace` replaces the base ConfigMap data with the overlay's
  `colonist.yaml`. Without it the second colonist would still mount the base config.
- The Deployment patch points `envFrom` at `researcher-secrets`; without it the second colonist
  reads the base Secret.
- The Cilium patch is required because the label transformer rewrites Deployment, pod, and Service
  selectors but not the `endpointSelector`; a second instance outside its policy is unprotected.
  The escaped `~1` is JSON Pointer for the `/` in the label key.

Prefixes accumulate: the base prefix `colonist-` applies to the base names, then the overlay prefix
`researcher-` applies on top. The rendered Service, Deployment, and policy are therefore
`researcher-colonist-colonist`, the ConfigMap is
`researcher-colonist-colonist-config-<hash>`, and the advertisable origin is
`http://researcher-colonist-colonist.cloud-colony.svc.cluster.local:8080/`.

Also:
- the reciprocal LiteLLM and Lens policies select `app.kubernetes.io/instance: researcher`;
- LiteLLM registers `agent_name: researcher` with its own `agent_card_params` generated from that
  colonist's served card;
- the colonist's `capabilities.peers.allow` names peers by their registered agent names.

Nothing about the image changes between the two colonists. If a peer may call back, both sides
list each other, both LiteLLM entries exist, and each prompt directory excludes only the immediate
requester.

## Validating

```sh
pnpm check:deploy
```

This gate needs Docker. It parses every manifest, asserts the deployment contract (one replica,
digest pin, non-root, read-only root filesystem, probes, secret source, no `COLONIST_BASE_URL`
override), asserts the exact ingress and egress sets with no CIDR/FQDN widening, checks that the
mounted config advertises the rendered Service origin, renders the base with a pinned kustomize
image, confirms the ConfigMap name is content-hashed and referenced by the Deployment volume, and
parses every YAML block in `deploy/README.md` so copy-paste snippets stay valid.
