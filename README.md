# cloud-colony

A foundation for self-hosted cloud agents. The shared runtime lives in `src/runtime`; the single `colonist` entrypoint under `src/agents/colonist/` serves an Agent2Agent (A2A) 1.0 endpoint and generates text through pi-durable and LiteLLM. Behaviour is driven by a mounted YAML config (`configs/colonist.yaml` is the reference); the image never bakes a config.

## Installation

Use the Node.js version in [`.node-version`](.node-version) and the pnpm version in [`package.json`](package.json).

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
chmod 600 .env
# Set LITELLM_BASE_URL and LITELLM_API_KEY in .env. COLONIST_CONFIG defaults to configs/colonist.yaml.
pnpm dev
```

The server reads its config from `COLONIST_CONFIG` (default `configs/colonist.yaml`) and listens on the port in that config (8080 by default). Discover it at `GET /.well-known/agent-card.json` and send an A2A `SendMessage` to the JSON-RPC URL advertised by the card. Each request uses a fresh in-memory conversation with the LiteLLM model named by `model.id` in the config.

Other colonists are reached only through LiteLLM: `capabilities.peers` in the config names the peers this colonist may call, and a `SendMessage` carrying `metadata.delegate` is forwarded to that peer through the gateway.

`pnpm start` runs the compiled colonist at `dist/agents/colonist/index.js`; it reads injected environment variables and never loads `.env`. The image is `ghcr.io/noxels/cloud-colony-colonist`, built from `src/agents/colonist/Dockerfile`.

Run `make colonist` to build and start the container and chat with it from your terminal. Type `/quit` or press Ctrl+C to exit. Set `LITELLM_BASE_URL` in `.env` to an endpoint reachable from Docker.

[Documentation](docs/README.md)
