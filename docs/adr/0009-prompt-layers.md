# 0009. The system prompt is an image-owned base plus an operator overlay

- Status: accepted
- Date: 2026-12-09

## Context

Before this record the colonist image owned the only system prompt. `src/runtime/llm/client.ts`
hardcoded both `systemInstructions` and a fixed greeting `userMessage`, and bootstrap copied the
same instruction string into telemetry. The config had no prompt field, and an incoming A2A message
was ignored unless it delegated to a peer. An operator could not set roleplay, tone, or tasking
instructions without rebuilding the image.

Two kinds of text were mixed in one place:
- rules the runtime must state for itself: the response contract, the enabled capabilities, and
  permissions;
- content only the operator knows: persona, tasking, domain vocabulary, and tone.

## Decision

Split the system prompt into two layers and render them as ordered pi-durable prompt sections.
1. **`colony` base prompt** — image-owned, generated from `metadata` and the enabled composition.
   It names the colonist, describes the A2A response contract, lists the enabled capabilities, and
   states the non-negotiable runtime rules. A request cannot change it.
2. **`operator` overlay** — optional, loaded from one configured source. It is appended after the
   base as a second, untagged prompt section. It may add roleplay, persona, tasking, tone, and
   domain instructions.

The base stays authoritative for runtime and tool rules. The overlay cannot grant a capability and
cannot relax a rule; code, not the prompt, enforces permissions.

The first source is a file:

```yaml
prompt:
  file: /etc/colonist/prompts/roleplay.md
  maxBytes: 32768
  refreshSeconds: 0
```

- `prompt` is optional. Absence means base-only behavior.
- `file` resolves relative to the config file's directory.
- Exactly one source is required. Later records extend the same block with an HTTP(S) source and a
  LiteLLM prompt-hub source.
- `maxBytes` defaults to 32 KiB with a 64 KiB hard cap, measured on the raw bytes before decoding.
- `refreshSeconds: 0` or absence takes one boot-time snapshot. A positive value re-reads
  periodically; a failed refresh keeps the last known good prompt and logs one warning.
- Decoding is strict UTF-8. A leading BOM is stripped, line endings are normalized to `\n`, and
  empty or whitespace-only content is rejected.

The overlay is loaded before the listener binds. A missing, unreadable, empty, invalid, or oversize
source fails boot with one actionable line and no listener. A refresh failure after boot is not
fatal: the process keeps serving the last snapshot.

The incoming `TextRequest.text` is submitted as the user message. The fixed greeting is gone.

Telemetry records the rendered prompt in `gen_ai.system_instructions`, the actual input in
`gen_ai.input.messages`, and `cloud_colony.prompt.source` plus `cloud_colony.prompt.digest`. Logs
carry source metadata and the digest, never prompt content or a credential.

`config check` and `config explain` stay offline. They validate the prompt block's shape and print
the resolved path; they do not read the content.

## Consequences

- Changing persona or tasking is a file mount and a restart, not an image build. A positive refresh
  interval also picks up a changed mount without a restart.
- The base prompt is derived from the same composition that builds the card, so a capability that
  is enabled but unimplemented still fails boot before either is served.
- A prompt file is a runtime input with a boot-time failure mode, like the config. It is not a
  capability and declares no egress or secret of its own.
- The operator overlay is untrusted text. It is appended verbatim; it is not rendered through a
  template language and has no access to runtime state.
- The prompt digest changes whenever the base or overlay changes, which makes a rollback visible in
  telemetry even when the model name is unchanged.

## Addendum: HTTP(S) and Langfuse prompt sources

The operator overlay can also come from an HTTP(S) URL. The `url` source is fetched once at boot
and, when `refreshSeconds > 0`, reloaded on the same store used by the file source. A failed reload
keeps the last known good prompt.

```yaml
prompt:
  url: https://cloud.langfuse.com/api/public/v2/prompts/colonist-roleplay?label=production
  format: langfuse
  basicAuth:
    username: ${LANGFUSE_PUBLIC_KEY}
    password: ${LANGFUSE_SECRET_KEY}
  maxBytes: 32768
  timeoutMs: 5000
  refreshSeconds: 300
```

- One shared HTTP transport owns the request timeout (default 5s, cap 30s), the raw byte cap, and
  the redirect policy. Redirects are refused rather than followed, because the configured URL is
  also the destination the cluster's egress policy allows.
- `format: text` reads the response body. `format: langfuse` reads `GET
  /api/public/v2/prompts/{name}` with Basic auth and requires a string `prompt`; a chat prompt
  (an array of messages) is rejected with an actionable error.
- `basicAuth` is sugar for `Authorization: Basic base64(username:password)`. Generic `headers`
  covers bearer and custom auth. The schema rejects both forms of auth at once.
- `url` must be HTTP(S), with no credentials in the URL and no fragment. `config explain` prints the
  prompt egress as `host:port` and masks basic-auth and header values.
- Langfuse is used here only as a prompt store. This repository does not export traces to Langfuse.

The deployment adds a narrow Cilium egress rule for the Langfuse endpoint; the base policy is not
widened to general internet egress.

## Addendum: the LiteLLM prompt hub source

The same overlay can be fetched by prompt id from the LiteLLM proxy that already serves the model:

```yaml
prompt:
  litellm:
    promptId: colonist-roleplay
    version: 3
    environment: production
  maxBytes: 32768
  timeoutMs: 5000
  refreshSeconds: 300
```

- The endpoint is `GET /prompts/{prompt_id}` at the proxy root, not under `/v1`. The colonist
  derives the origin from `LITELLM_BASE_URL` and appends the prompt path, so `LITELLM_BASE_URL`
  remains the only gateway address.
- `version` is sent as the pinned proxy's `.vN` prompt-id suffix; `environment` is sent as the
  `environment` query parameter. With both absent the proxy serves its latest/default prompt.
- Auth is the existing `Authorization: Bearer ${LITELLM_API_KEY}`. No prompt-specific secret is
  added, and the key never appears in config or logs.
- The response's `raw_prompt_template.content` is the overlay. When the proxy leaves that null, the
  adapter falls back to `prompt_spec.litellm_params.prompt_data`, accepting both the flat
  `{content, metadata}` and template-keyed shapes.
- The resolved `prompt_spec.version` and `prompt_spec.environment` are recorded in telemetry, so a
  rollout is visible even when the prompt id is stable.
- The shared HTTP transport, byte cap, timeout, and refresh behavior are reused. A failed refresh
  keeps the last known good prompt.

In LiteLLM 1.110.x the endpoint is admin-gated: a virtual key with only `metadata.prompts` cannot
read it, because the handler still requires proxy-admin view. Grant the colonist's key the minimum
that satisfies that check, or keep using the file or Langfuse source. This source adds no egress
beyond the LiteLLM gateway that is already baseline.
