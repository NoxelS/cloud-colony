# Development and delivery

The shared runtime lives in `src/runtime/` (A2A server, executor, task store, LLM client, telemetry, health probes, config loader). The single colonist entrypoint lives under `src/agents/colonist/` and generates a greeting in a fresh pi-durable conversation for each request. Behaviour is driven by a mounted YAML config; the image never bakes one.

## Development

Use the exact Node 24 LTS version in [`.node-version`](../.node-version) and the pnpm version in the `packageManager` field of [`package.json`](../package.json). Docker is required for infrastructure linting and container checks. Run commands from the repository root.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
chmod 600 .env
# Set LITELLM_BASE_URL and LITELLM_API_KEY in .env.
pnpm dev
```

`pnpm dev` loads the optional `.env` from the repository root. Existing environment variables take precedence. `pnpm start` reads injected environment variables; it does not load `.env`. Set `LITELLM_BASE_URL` to the OpenAI-compatible API base URL (for example `https://litellm.example.com/v1`) and `LITELLM_API_KEY` to a LiteLLM key. The model is selected by `model.id` in the config: it is the LiteLLM `model_name` sent with every request, and there is no model environment variable. `model.name` is an optional display label and defaults to `model.id`. The id must match a `model_name` in LiteLLM's `model_list`, and the colonist's virtual key must be allowed to call it. A config naming an unknown alias still parses and boots; LiteLLM rejects the request. A greeting allows up to 128 output tokens and a 30-second request timeout, with retries disabled.

The colonist reads its config from `COLONIST_CONFIG` or `--config <path>`. Precedence is one way: `COLONIST_BASE_URL` always replaces `server.baseUrl` when it is set, so the environment wins over the YAML file. Validate a config with `pnpm colonist config check <path>`, print the resolved config with its enabled capabilities, required secret names, and required egress with `pnpm colonist config explain <path>`, and print the JSON schema with `pnpm colonist schema`. Any value the config took from the environment prints as `***`, so a key interpolated into the file never reaches a terminal.

To run the production build:

```sh
pnpm build
node --env-file=.env dist/agents/colonist/index.js
```
| Command                | Purpose                                                              |
| ---------------------- | -------------------------------------------------------------------- |
| `pnpm dev`             | Run the application and watch for source changes                     |
| `pnpm build`           | Compile application JavaScript into `dist/`                          |
| `pnpm start`           | Execute the compiled application                                     |
| `pnpm colonist`        | Validate configs, explain a config, and print the config JSON schema |
| `pnpm lint`            | Check formatting, imports, and lint rules with Biome                 |
| `pnpm format`          | Apply formatting and safe fixes                                      |
| `pnpm typecheck`       | Check application, test, and configuration types                     |
| `pnpm test`            | Build and smoke-test the compiled entrypoint                         |
| `pnpm check`           | Run linting, type checking, and tests (no Docker daemon needed)      |
| `pnpm check:infra`     | Validate workflows and the colonist Dockerfile with pinned linters   |
| `pnpm check:deploy`    | Validate the deploy/kustomize manifests and their rendered output    |
| `pnpm check:container` | Build and smoke-test the local container                             |

The smoke tests launch the compiled application, discover its card, and invoke it over A2A against a local mock of LiteLLM. They cover concurrent greetings, invalid requests and configuration, provider rejection and recovery, `.env` loading, and shutdown. The container check runs the same fixture inside the image with external networking disabled.

To run the container against LiteLLM, supply credentials and a config at runtime:

```sh
docker build --file src/agents/colonist/Dockerfile --tag cloud-colony-colonist:local .
docker run --rm -p 127.0.0.1:8080:8080 --env-file .env \
  --mount "type=bind,src=$PWD/configs/colonist.yaml,dst=/colonist.yaml,readonly" \
  --env COLONIST_CONFIG=/colonist.yaml \
  cloud-colony-colonist:local
```

Each container starts one colonist process. Use a different container name for each concurrent instance. Set `LITELLM_BASE_URL` to an endpoint reachable from that container. If LiteLLM runs on the Mac host, use `host.docker.internal` in place of `localhost`.

The image runs as a non-root user and includes compiled code and production dependencies owned by root. Supply the LiteLLM key when starting the container. `.env` and `configs/` are excluded from the build context; the config is mounted, never baked.

VS Code extension recommendations and formatter settings are included. Biome handles JavaScript, TypeScript, and JSON.

## Environment configuration

Development loads the optional root `.env` through Node's built-in `--env-file-if-exists` support in `pnpm dev`. Fill in `LITELLM_BASE_URL` (including `/v1`) and `LITELLM_API_KEY` in your local file. Existing shell/environment values take precedence. Restart `pnpm dev` after changing `.env`.

`.env` is ignored by Git and excluded from Docker builds. `.env.example` contains the variable names and a local endpoint placeholder; it must never contain real credentials. CI tests use temporary fixtures and dummy keys.

Application code reads the same environment interface in either mode:

```ts
const baseUrl = process.env.LITELLM_BASE_URL;
const apiKey = process.env.LITELLM_API_KEY;
```

The colonist validates both values before making requests to LiteLLM. It reports provider failures without logging credentials.

`pnpm start` and the production container read only the environment provided at startup. They do not load `.env`. For a local container test, Docker can supply the file explicitly with `docker run --env-file .env <image>`.

## A2A service

The listener port comes from `server.port` in the config (8080 by default). The card advertises `http://127.0.0.1:<port>/` by default. Set `server.baseUrl` in the config to the HTTP or HTTPS origin reachable by callers when the colonist runs behind a Service or a port mapping. The HTTP listener binds to all container interfaces.

```sh
curl -fsS http://127.0.0.1:8080/.well-known/agent-card.json
curl -fsS http://127.0.0.1:8080/ \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"greeting-1","role":"ROLE_USER","parts":[{"text":"Hello"}]}}}'
```

The response contains a greeting in `result.message.parts`. A model failure returns a JSON-RPC error. Greeting requests leave no task history. Both `/healthz` and `/readyz` report HTTP availability without calling the model. SIGTERM and SIGINT stop the listener and drain active HTTP requests.

## Peers through LiteLLM

A colonist reaches other colonists only through LiteLLM. Set `capabilities.peers` in the mounted config:

```yaml
capabilities:
  peers:
    allow: [hello-world]
    gatewayBaseUrl: http://litellm.litellm.svc.cluster.local:4000
```

`allow` is required and non-empty, and every name must match `^[a-z0-9-]+$` because it becomes a URL path segment at the gateway and a skill id on the card. `gatewayBaseUrl` is optional; without it the gateway is the origin of `LITELLM_BASE_URL` with its `/v1` path dropped, so `POST <origin>/a2a/<peer>` and `<origin>/a2a/<peer>/.well-known/agent-card.json` are the two paths used. Peer traffic needs no egress beyond LiteLLM; an override adds a destination `config explain` names under required egress.

At boot the colonist fetches every allowed peer's card through the gateway concurrently, against a single five-second budget. A peer that does not answer, or answers with something that is not an agent card, is logged and left out of the card; it never stops the process and never delays the listener past its liveness window. Each reachable peer contributes one `delegate-<peer>` skill, so the served card shows the real topology.

To delegate, send a `SendMessage` whose `params.metadata.delegate` names an allowlisted peer:

```sh
curl -fsS http://127.0.0.1:8080/ \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"metadata":{"delegate":"hello-world"},"message":{"messageId":"1","role":"ROLE_USER","parts":[{"text":"Hello"}]}}}'
```

The message is forwarded once through the gateway with the colonist's own LiteLLM key and the peer's text reply is returned. `message.metadata.delegate` is also accepted, but `params.metadata` is the documented place; a message that names no peer is answered by the local model as before. A peer outside the allow list, an unknown peer, or an unreachable peer returns one A2A error; there is no retry and no direct pod-to-pod call. A config without `capabilities.peers` behaves exactly as before and needs no extra secret.

## Local A2A chat

With Docker running and the repository dependencies installed, configure `.env` with the LiteLLM endpoint and key. Use `host.docker.internal` for a LiteLLM server running on the Docker Desktop host.

```sh
make colonist
```

The target builds the colonist image, starts it on loopback, waits for readiness, and launches the interactive client. Enter a message to see the reply. Type `/quit`, press Ctrl+D, or press Ctrl+C to exit and stop the container.

Override the local port or env file with `A2A_PORT=8081` or `ENV_FILE=path/to/file`. The target passes the advertised origin to the container through `COLONIST_BASE_URL`, so it works with any config key order. To chat with a colonist that is already running, use `pnpm a2a:client http://127.0.0.1:8080`.

## Sisyphus rollout

When deploying, run the published image by digest in a one-replica Deployment behind a private ClusterIP Service on port 8080. Set `server.baseUrl` in the mounted config to that Service's origin, use the two HTTP probes, and allow at least 40 seconds for termination. Set `LITELLM_BASE_URL` to `http://litellm.litellm.svc.cluster.local:4000/v1` and inject a dedicated model-scoped `LITELLM_API_KEY` from a SOPS-managed Secret.

Allow LiteLLM egress to the colonist and colonist ingress from LiteLLM on TCP 8080. Allow colonist egress to LiteLLM and LiteLLM ingress from the colonist on TCP 4000, as well as colonist egress to cluster DNS. Keep the colonist Service private because the local A2A listener relies on the network boundary. Clients authenticate at LiteLLM.

In the LiteLLM HelmRelease, add the following under `values.proxy_config`. This example assumes a Service named `colonist` in the `cloud-colony` namespace. The colonist serves the card itself at `/.well-known/agent-card.json`, derived from the mounted config; that served card is the source of truth. LiteLLM's registry loader skips any entry without `agent_card_params`, and the A2A routing path reads the upstream URL from `agent_card_params.url`, so a bare top-level `url` never registers.

LiteLLM 1.110.x does not fetch the colonist's card. Its proxy serves the configured `agent_card_params` fields verbatim, rewriting only the URL to point at the proxy; it does not fill in defaults for a config-loaded entry. A URL-only entry therefore registers but serves a card that is just that URL, with no name, description, version, skills, or capability flags. Until a LiteLLM upgrade re-syncs the upstream card, regenerate the entry from the served card at deploy time — fetch `/.well-known/agent-card.json` and write its fields into `agent_card_params` — so the copy the proxy serves matches the colonist. This duplication is a known limitation of LiteLLM 1.110.x, not a solved problem; whoever upgrades LiteLLM should drop it.

The entry below shows the shape with the duplication in place. Generate the field values from the served card, not by hand.

```yaml
agents:
  - agent_name: colonist
    agent_card_params:
      name: Colonist
      description: Returns a model-generated greeting.
      url: http://colonist.cloud-colony.svc.cluster.local:8080/
      protocolVersion: "1.0"
      version: "0.0.0"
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

The reusable manifests for this shape live in [`deploy/kustomize/colonist/`](../deploy/kustomize/colonist) and are documented in [`deploy/README.md`](../deploy/README.md), including the reciprocal LiteLLM and Lens network-policy edits a consumer must make and the Flux wiring needed to point at this base.

The served card for the reference config is the committed golden file, `tests/contract/card.golden.json`: name and description from `metadata`, version from the runtime package version unless the config overrides it, `text/plain` input and output modes, and the base text-generation skill plus the skills and capability flags every enabled capability contributes. The card JSON is byte-stable across runs, so #12 can document it and CI can diff it.

Verify the colonist through `GET /v1/agents` and `GET /a2a/colonist/.well-known/agent-card.json` on `https://ai.noel.fyi`. Check that the card advertises the public HTTPS gateway URL, that a permitted virtual key receives a greeting there, and that a restricted key without the colonist grant is denied. Review existing unrestricted keys before onboarding the colonist.

## Containers and releases

CI builds the single colonist image, smoke-tests it, and vulnerability scans the `linux/amd64` and `linux/arm64` images. On `main`, the same job pushes both tested images and creates a multi-architecture tag. The colonist image uses:

```text
ghcr.io/noxels/cloud-colony-colonist:sha-<full-commit-sha>
```

After a successful merge to `main`, CI automatically applies the next patch version to the colonist image. For example, the image may be published as `ghcr.io/noxels/cloud-colony-colonist:v0.0.7` and `ghcr.io/noxels/cloud-colony-colonist:sha-<full-commit-sha>` with the same digest. CI then creates the Git tag and GitHub Release for that commit. See [CONTRIBUTING.md](../CONTRIBUTING.md) for version rules and retry behavior.
