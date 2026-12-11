# Architecture

One process serves one colonist. The process loads a YAML config, turns it into a runtime, and
serves an A2A 1.0 endpoint. Everything that identifies the colonist, selects its model, or enables
a capability comes from that config; the image contains no agent-specific behaviour.

## Layers

### `src/runtime/` — the shared runtime

Agent-agnostic code:

| Path            | Responsibility                                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/`       | Read the YAML, interpolate `${VAR}`, apply the environment override, validate against the `cloud-colony/v1` schema.                          |
| `capabilities/` | The capability contract and registry, the config schema derived from it, composition, and the capability modules.                            |
| `utils/`        | Shared helpers that are not capability-specific, such as HTTP(S) origin validation.                                                          |
| `a2a/`          | Build the agent card, translate A2A requests, run the JSON-RPC server, serve the card and the health probes.                                 |
| `llm/`          | Build the LiteLLM model from `model.id`/`model.name`, compose the base and operator prompt, and run one pi-durable conversation per request. |
| `telemetry/`    | Export spans to Lens over OTLP when tracing is configured.                                                                                   |
| `bootstrap.ts`  | The boot sequence below; the only module that wires configuration, capabilities, network, and the listener together.                         |

### `src/runtime/capabilities/` — the capability layer

A capability is one optional power a colonist can enable. Each capability is a module under
`src/runtime/capabilities/<id>/` that ships a config schema, a manifest, and a factory; the runtime
never knows a capability's internals. `peers/` and `tools/` are implemented modules. `memory/` and `mcp/` are scaffold modules that export only their empty config block, so enabling one fails
closed until a factory is registered.

The contract itself lives here: `contract.ts` is the registry, `schema.ts` derives the config
vocabulary from it, and `compose.ts` enables what the config names. `origin.ts` lives in
`src/runtime/utils/` because both the config schema and the peers capability use it.
[capabilities](capabilities.md) is the authoring guide.

### `src/agents/colonist/` — the entrypoint

`index.ts` calls `bootstrap()` and prints a thrown error as one line with exit status 1. The
Dockerfile in the same directory builds the single image. There is no other behaviour here: adding
a colonist does not add code, it adds a config.

`src/cli/` sits outside these layers: `colonist.ts` is the config CLI and `a2a-client.ts` is a
terminal client for a running colonist.

## Boot sequence

The order is deliberate: nothing listens until the process knows what it can do.
1. **Load.** Resolve the config from `--config <path>`, `COLONIST_CONFIG`, or the inline
   `COLONIST_CONFIG_B64` (base64, for sandboxes without a file mount). Read and parse the YAML,
   interpolate `${VAR}` references, and apply `COLONIST_BASE_URL` over `server.baseUrl`. A missing
   file, an invalid or oversize inline value, a YAML error, or a referenced variable that is not set
   stops here.
2. **Validate.** Parse the document against the strict `cloud-colony/v1` schema. Unknown keys are
   errors, so a typo cannot be silently ignored. The error names the field path.
3. **Compose.** Walk the enabled capabilities in the fixed order `memory`, `tools`, `mcp`, `peers`,
   independent of YAML key order. A capability with no implementation in this image fails the
   process; so does a declared secret that is not set. Factories are synchronous and make no network
   calls, because `config explain` runs the same composition.
4. **Prepare the prompt.** Build the image-owned base prompt from `metadata` and the enabled
   composition, then load the optional operator overlay from its configured source. The overlay is
   checked before anything listens: a missing, unreadable, empty, invalid, or oversize source stops
   the process. With `refreshSeconds > 0`, later reloads keep the last known good overlay.
5. **Prepare the model.** Read `LITELLM_BASE_URL` and `LITELLM_API_KEY`, validate the URL, and build
   the LiteLLM provider with `model.id` as the `model_name` and `model.name` as the display label.
   An `auto` context window, output cap, or reasoning flag is then read from LiteLLM
   `GET /model/info`; a missing cap stops boot, a missing reasoning flag turns thinking off with one
   warning. If tracing is configured, both `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY` must be
   set.
6. **Discover peers.** Only when `capabilities.peers` is enabled: read the LiteLLM agent registry
   (`GET /v1/agents`) and every allowed explicit endpoint's card concurrently, against one shared
   `capabilities.peers.discoveryTimeoutMs` deadline (five seconds by default). A peer that does
   not answer, an invalid or ambiguous name, and a registry error are logged and omitted. Discovery
   runs while `auto` model limits resolve, both before the base prompt is built.
7. **Build the tools.** Configured Pi tools plus `speak_to_colonist` when discovery found at least
   one peer. With no peer, the tool and the `## Colony peers` prompt section are omitted.
8. **Serve.** Build the card (a card defect throws before the socket binds), bind `0.0.0.0` on
   `server.port`, and register `GET /.well-known/agent-card.json`, `POST /`, `GET /healthz`, and
   `GET /readyz`. Start the prompt refresh timer after the listener opens.

## Fail closed

Fail closed means: a boot error stops the process before the listener binds. A running colonist
therefore never serves a card, or advertises a capability, that the process cannot honour.

These conditions fail the process:
- the config cannot be read, parsed, interpolated, or validated;
- `COLONIST_BASE_URL` or `server.baseUrl` is not an HTTP(S) origin;
- the config enables a capability that this image does not implement, or one whose declared secret
  is not set;
- a capability contributes an unsupported card flag or a duplicate skill id;
- `LITELLM_BASE_URL` or `LITELLM_API_KEY` is missing or the base URL is not HTTP(S);
- exactly one of `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY` is set;
- the configured operator prompt source is missing, unreadable, empty, invalid, or over its byte cap.

Two failures are deliberately not fatal:
- **Peer discovery.** Peers are external processes; if a peer's downtime killed its callers, one
  failure would cascade. The peer is logged and left out of the prompt directory and the tool set.
  Absence is visible in the prompt and in the boot log.
- **A model request.** LiteLLM rejecting a request returns one A2A error to that caller. The
  process stays up and serves the next request.
- **A prompt refresh.** A positive `prompt.refreshSeconds` re-reads the overlay after boot. A failed
  reload logs one warning and keeps the last known good prompt, because the previous prompt is
  still valid and the failure is visible.

The distinction is: state that the process itself must get right fails at boot; state that belongs
to another service degrades visibly at the point of use.

## A2A surface

- `GET /.well-known/agent-card.json` serves the card.
- `POST /` accepts A2A JSON-RPC 1.0 (`A2A-Version: 1.0`) with `SendMessage` and
  `SendStreamingMessage`. Only plain-text parts are accepted. The colonist card advertises
  runtime-owned streaming support; push notifications and extended agent cards remain unsupported.
- The card is byte-stable across runs and matches
  [`tests/contract/card.golden.json`](../tests/contract/card.golden.json). Its name is the title-cased
  `metadata.id`, its description is `metadata.description`, its version is `metadata.version` or the
  package version, and its skills are the base skill (`metadata.id`) plus whatever enabled
  capabilities contribute. `supportedInterfaces` is filled in by the server from the bound origin.
- `securitySchemes` is empty on purpose: the listener does not authenticate. Callers authenticate at
  LiteLLM, and the network policy keeps the Service private.
- `/healthz` and `/readyz` report process availability and never call the model. The card and the
  capability set are already fixed when the listener opens, so readiness needs no model check.
- SIGTERM and SIGINT close the listener and drain active requests; the deployment allows 40 seconds.

A stateless request creates a fresh in-memory pi-durable conversation. The prompt is two ordered
sections: `colony` (the image-owned base) first, then `operator` (the optional overlay). The
incoming `SendMessage` text is submitted as the user message, and the model's text is returned.
Without durable sessions, nothing is persisted and the request leaves no task history. Prompt
telemetry records the rendered sections, the actual input, and the source plus SHA-256 digest; it
never records prompt content in logs.

### Streaming task lifecycle

`SendStreamingMessage` is opt-in: clients use it only when requested and the AgentCard advertises
`capabilities.streaming: true`. The stream begins with a Task snapshot, then carries status and
artifact updates with that task's IDs. A successful task publishes its final artifact before the
terminal `COMPLETED` status; a failed task ends as sanitized `FAILED` without a final artifact.
Invalid input and invalid reply targets fail before task admission as JSON-RPC errors.

Artifact updates are keyed by `artifactId`. `append: false` replaces that artifact's content;
`append: true` appends the update's parts to it. Progress chunks use `lastChunk: false`; a successful
settled answer ends with its canonical text marked `lastChunk: true`. Preview text can be revised,
so clients must apply replacement/append semantics and must not treat a preview as the final answer.
When tools are enabled, intermediate assistant text stays private until settlement; only the fixed
`Running a tool.` / `Tool finished.` lifecycle messages are exposed. Tool names, arguments, paths,
outputs, diagnostics, and model reasoning are never sent as progress.

Transient stateless tasks live only while observed; when the last stream disconnects,
their private execution is stopped. Durable session work continues without an HTTP observer and can
be reattached with `SubscribeToTask`; a new subscriber receives the current task snapshot and live
updates, not a replay of earlier progress. A durable worker failure is sanitized for subscribers
and follows the existing recovery/quarantine path.

## The boundary with a cluster

This repository produces an image, a Kustomize base, and the sandbox setup command. The command
talks to an OpenShell gateway, not to a Kubernetes API server.

| This repository owns                                    | The consumer's cluster repository owns                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------- |
| The runtime, the capability contract, and the image     | The namespace, the Flux `Kustomization`, and the image digest bump     |
| The reference config shape and `config check`/`explain` | The mounted ConfigMap content, including `server.baseUrl`              |
| The Kustomize base: Deployment, Service, Cilium policy  | The SOPS-encrypted Secret and its keys                                 |
| The sandbox setup command and its policy/profile shapes | The OpenShell gateway, its storage, and the exposed gateway URL        |
| The LiteLLM gateway contract the colonist relies on     | The matching LiteLLM `agent_card_params` entry and reciprocal policies |

[deployment](deployment.md) describes each hand-off, [sandbox](sandbox.md) describes the OpenShell
path, and [deploy/README](../deploy/README.md) has the edits in full.
