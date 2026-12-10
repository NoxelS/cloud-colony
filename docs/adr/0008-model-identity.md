# 0008. Model identity lives in config

- Status: accepted
- Date: 2026-12-08

## Context

The v0.1 runtime compiled its model alias into the image. Changing the model meant rebuilding and
republishing the image, even though LiteLLM already selects a backend by `model_name` and
authorizes it per virtual key. A config-driven colonist cannot have its model hardcoded.

## Decision

`model` is a required config block:
- `provider` must be `litellm`; no other provider is wired;
- `id` is the LiteLLM `model_name` sent with every request. It must match a `model_list` entry and
  the colonist's key must be allowed to call it;
- `name` is an optional display label and defaults to `model.id`; it never selects the model.

The request shape is configuration too. `model.contextWindow` (default 131072),
`model.maxTokens` (default 16384), `model.reasoning`, `model.thinkingLevel`, and `model.compat`
describe the backend, and `runtime` carries the stream timeout (600 seconds), provider retries,
durable retry, compaction, shutdown drain, and telemetry export budgets. `contextWindow`,
`maxTokens`, and `reasoning` may be `auto`, which is read from LiteLLM `GET /model/info` at boot.

The config schema does not validate `model.id` against LiteLLM. A config naming an unknown alias
parses and boots, and LiteLLM rejects the request.

## Consequences

- Switching models is a ConfigMap edit and a rollout, not an image build.
- A wrong alias is discovered at the first request, not at boot. `config check` cannot see the
  gateway, and a boot-time catalogue lookup would make startup depend on LiteLLM and duplicate its
  authorization.
- The model is visible in the card only indirectly: the card describes the agent, not its backend.
- The hardcoded model of v0.1 is gone; this record supersedes it.
