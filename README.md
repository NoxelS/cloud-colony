# cloud-colony

A colonist: a self-hosted agent that serves an Agent2Agent (A2A) 1.0 endpoint and generates text
through pi-durable and LiteLLM. Identity, model, port, and capabilities come from a mounted YAML
config; the image contains none of it.

| Layer                       | One line                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------- |
| `src/runtime/`              | Shared runtime: config, capability composition, A2A server, LLM client, telemetry, and boot. |
| `src/runtime/capabilities/` | The capability contract, config schema, composition, and modules starting with `peers`.      |
| `src/runtime/utils/`        | Shared helpers that are not capability-specific, such as HTTP(S) origin validation.          |
| `src/agents/colonist/`      | The thin entrypoint that calls `bootstrap()`, and the single Dockerfile.                     |

## Install and run

Use the Node version in [`.node-version`](.node-version) and the pnpm version in
[`package.json`](package.json). Docker is needed for the container and infrastructure checks.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
chmod 600 .env
# Set LITELLM_BASE_URL (including /v1) and LITELLM_API_KEY in .env.
pnpm dev
```

The server reads [`configs/colonist.yaml`](configs/colonist.yaml) through `COLONIST_CONFIG` (set in
`.env.example`) and listens on `server.port` (8080). `pnpm dev` loads the optional root `.env`;
existing environment variables win. `pnpm start` runs the compiled entrypoint and reads only the
environment it is given.

Validate or inspect a config:

```sh
pnpm colonist config check configs/colonist.yaml
pnpm colonist config explain configs/colonist.yaml
```

`explain` prints the resolved config (environment-derived values masked), the enabled capabilities,
the required secret names, and the required egress. Like `pnpm dev`, `pnpm colonist` loads the
optional root `.env`.

## Discover and call it

```sh
curl -fsS http://127.0.0.1:8080/.well-known/agent-card.json
curl -fsS http://127.0.0.1:8080/ \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"1","role":"ROLE_USER","parts":[{"text":"Hello"}]}}}'
```

A message is answered by the local model; a message carrying `params.metadata.delegate: <peer>`
with `capabilities.peers` enabled is forwarded once through LiteLLM. See
[config](docs/config.md) and [capabilities](docs/capabilities.md).

## Container

```sh
make colonist
```

The target builds `ghcr.io/noxels/cloud-colony-colonist` locally, starts it on loopback, waits for
readiness, and opens an interactive A2A client. Set `LITELLM_BASE_URL` to an endpoint reachable from
Docker (`host.docker.internal` replaces `localhost`). Override `A2A_PORT`, `ENV_FILE`, or `CONFIG`
to change the defaults.

## OpenShell sandbox

```sh
pnpm colonist sandbox --config configs/colonist.yaml
```

This creates or converges one OpenShell sandbox from the config, policy, profiles, and secret
environment, and prints its A2A origin. `LITELLM_API_KEY` is supplied to the sandbox as a
placeholder and substituted at egress, never passed into the sandbox. See
[sandbox](docs/sandbox.md) for the boundary, defaults, credential brokering, ingress, and limits.

## Checks

```sh
pnpm check           # lint, typecheck, tests, documentation links; no Docker
pnpm check:infra     # workflows and the colonist Dockerfile; Docker
pnpm check:deploy    # deploy/kustomize manifests and render; Docker
pnpm check:container # build and smoke-test the image; Docker
pnpm check:sandbox   # live OpenShell + LiteLLM smoke test; opt-in
```

`pnpm check` also runs `pnpm colonist config check configs/colonist.yaml` in CI.

## Documentation

- [Documentation index](docs/README.md)
- [Architecture](docs/architecture.md)
- [Configuration](docs/config.md)
- [Capabilities](docs/capabilities.md)
- [Deployment](docs/deployment.md)
- [Sandbox](docs/sandbox.md)
- [Contributing](CONTRIBUTING.md)
