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
