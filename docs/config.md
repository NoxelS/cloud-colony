# Configuration

One YAML document describes one colonist. The image never contains a config; the process reads a
file named by `--config <path>` or `COLONIST_CONFIG`, or the base64-encoded value in
`COLONIST_CONFIG_B64` when it runs in a sandbox. The reference file is
[`configs/colonist.yaml`](../configs/colonist.yaml).

```yaml
apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: colonist
  description: Returns a model-generated greeting.
model:
  provider: litellm
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
  contextWindow: auto
  maxTokens: auto
  reasoning: auto
  thinkingLevel: medium
  compat:
    maxTokensField: max_tokens
    thinkingFormat: qwen
    thinkingTokenBudgetField: thinking_budget
server:
  port: 8080
runtime:
  stream:
    timeoutMs: 600000
    maxRetries: 3
# prompt:
#   file: prompts/roleplay.md
# capabilities:
#   peers:
#     allow: "*"
#     discovery:
#       litellm: true
#       endpoints:
#         - name: researcher
#           url: http://researcher-colonist.cloud-colony.svc.cluster.local:8080/
```

## Fields

The schema is strict at every level: an unknown key is an error, and the message names the field
path. `pnpm colonist schema` prints the JSON schema, with the one exception noted under
[the CLI](#the-cli).

### `apiVersion` and `kind`

| Field        | Required | Value             |
| ------------ | -------- | ----------------- |
| `apiVersion` | yes      | `cloud-colony/v1` |
| `kind`       | yes      | `Colonist`        |

### `metadata`

| Field         | Required | Rules                                                                                                 |
| ------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `id`          | yes      | Lowercase letters, digits, and hyphens; must not start or end with a hyphen. The colonist's identity. |
| `description` | yes      | Non-empty. The one-line description in the A2A card.                                                  |
| `version`     | no       | Non-empty. The card version. Defaults to the runtime package version.                                 |

`id` names the colonist in telemetry (`cloud-colony-<id>`), titles the card name (`colonist` becomes
`Colonist`), and is the id of the base skill. It does not select an image: every colonist runs the
same image.

### `model`

| Field                           | Required | Rules                                                                                                                                                          |
| ------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                      | yes      | `litellm`. No other provider is wired.                                                                                                                         |
| `id`                            | yes      | The LiteLLM `model_name` sent with every request. It must match an entry in LiteLLM's `model_list`, and the colonist's virtual key must be allowed to call it. |
| `name`                          | no       | Display label only. Defaults to `model.id`. It does not select the model.                                                                                      |
| `contextWindow`                 | no       | Context window in tokens, or `auto`. Defaults to `131072`.                                                                                                     |
| `maxTokens`                     | no       | Maximum output tokens per request, or `auto`. Defaults to `16384`.                                                                                             |
| `reasoning`                     | no       | `true`, `false`, or `auto`. Defaults to `auto`.                                                                                                                |
| `thinkingLevel`                 | no       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Defaults to `medium`.                                                                            |
| `thinkingBudgets`               | no       | Token budget per thinking level: `minimal`, `low`, `medium`, `high`. Needs `compat.thinkingTokenBudgetField`.                                                  |
| `thinkingLevelMap`              | no       | Maps a thinking level to a provider value, or `null` for unsupported.                                                                                          |
| `compat`                        | no       | Field-by-field overrides of pi-ai's OpenAI-completions compatibility.                                                                                          |
| `samplingParams`                | no       | Extra request parameters merged last, so they override named fields.                                                                                           |
| `samplingParamsByThinkingLevel` | no       | Per-thinking-level sampling parameters; higher precedence than `thinkingBudgets`.                                                                              |

`model.id` is not checked against LiteLLM at boot in `config check`: an unknown alias parses. Boot
and `config explain` resolve `auto` and then report that LiteLLM did not list the model.

Precedence: a literal YAML value (after `${ENV}` interpolation) always wins. `auto` reads
`GET /model/info` at the LiteLLM proxy root, using `LITELLM_BASE_URL` and `LITELLM_API_KEY`:
- `contextWindow` reads `model_info.max_input_tokens`;
- `maxTokens` reads `model_info.max_output_tokens`, falling back to `model_info.max_tokens`;
- `reasoning` reads `model_info.supports_reasoning`.

In pinned LiteLLM 1.110.x `/model/info` is an admin endpoint: a colonist key without proxy-admin
view receives HTTP 403, and an `auto` context window or output cap then fails boot. Grant the key
that view, or set `contextWindow` and `maxTokens` literally and keep only `reasoning: auto`.

A missing context window or output cap fails boot with the field to set explicitly. A missing
reasoning flag only turns thinking off and prints one warning. For a model whose provider limits are
lower than the defaults, set `contextWindow`/`maxTokens` explicitly or use `auto`; an output cap
above the provider's is a provider error, not a colonist error.

`compat` exists because a gateway in front of many backends cannot be recognized from its URL.
`maxTokensField` defaults to `max_tokens`. `thinkingFormat` tells pi-ai how to send thinking
(`enable_thinking` for `qwen`, for example), and `thinkingTokenBudgetField` names the top-level
field that carries a `thinkingBudgets` value (`thinking_budget` for Qwen, DashScope, and SGLang;
`thinking_token_budget` for vLLM; `thinking_budget_tokens` for llama.cpp). A `thinkingBudgets` entry
without that field is rejected at parse time.

pi-ai also guesses `supportsDeveloperRole` from the base URL, and guesses yes for any gateway it
does not recognize while reasoning is on, which sends the instructions as a `developer` message
instead of a `system` message. Non-OpenAI backends behind LiteLLM often reject that role, so the
reference config pins `supportsDeveloperRole: false`.

### `runtime`

Optional; every block defaults, so omitting it gives the values below.

Each block defaults, so omitting `runtime` gives these values:
- `stream.timeoutMs` (600000): one model request.
- `stream.maxRetries` (3): provider retries for a transient failure (408, 409, 429, 5xx, network).
- `stream.maxRetryDelayMs` (60000): cap on a server-requested retry delay.
- `retry.enabled` (false): pi-durable retry of a failed run. Opt-in: a retry can follow a committed partial.
- `retry.maxRetries` (3): attempts when `retry.enabled` is true.
- `retry.baseDelayMs` (2000): first backoff step.
- `retry.maxAgentDelayMs` (60000): cap on the agent-requested delay.
- `compaction.enabled` (true): threshold and overflow compaction.
- `compaction.reserveTokens` (16384): answer room; generation compacts above `contextWindow` minus this value.
- `compaction.keepRecentTokens` (20000): approximate context a summary keeps verbatim.
- `shutdown.drainTimeoutMs` (610000): how long a shutdown waits for in-flight requests; at least `stream.timeoutMs`.
- `telemetry.exportTimeoutMs` (10000): one OTLP export.
- `modelInfoTimeoutMs` (5000): one `GET /model/info` lookup at boot.

Cross-field checks run twice. `config check` validates literal values only and never reaches the
network: `maxTokens + compaction.reserveTokens` and `compaction.keepRecentTokens + reserveTokens`
must fit inside `contextWindow`, a thinking budget must leave 1024 answer tokens under `maxTokens`,
`thinkingBudgets` requires `compat.thinkingTokenBudgetField`, and `shutdown.drainTimeoutMs` must be at
least `stream.timeoutMs`. Boot and `config explain` resolve `auto` first and then run the same checks
on the effective values, so a resolved combination that does not fit fails there.

The stream timeout covers one request. A reply that reaches `maxTokens` still returns its text with
`[Response truncated: the model reached model.maxTokens=<n> before finishing. ...]` appended; a
request that ends in a provider error, in an abort, or with no answer at all raises one error that
names the limit to change, never the provider's own message or a credential.

### `server`

| Field     | Required | Rules                                                                                                                             |
| --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `port`    | yes      | Integer `0`–`65535`. `0` binds an ephemeral port.                                                                                 |
| `baseUrl` | no       | HTTP(S) origin with no path, query, fragment, or credentials, for example `https://colonist.example.test`. The advertised origin. |

The listener always binds `0.0.0.0` on `port`. Without `baseUrl`, the card advertises
`http://127.0.0.1:<bound port>/`. Set `baseUrl` to the origin callers actually use — a Service
origin or a published port mapping. The deployment sets it from the mounted ConfigMap; locally,
`make colonist` sets `COLONIST_BASE_URL` instead.

`COLONIST_BASE_URL` always replaces `server.baseUrl` when it is set, in both `config check` and at
boot. That is the only environment override of a config value, and the two can never disagree
because the override is applied before validation.

### `prompt`

Optional. Absence means the colonist uses only the image-owned base prompt. When present, exactly
one source is required: `file`, `url`, or `litellm`.

Local file:

```yaml
prompt:
  file: /etc/colonist/prompts/roleplay.md
  maxBytes: 32768
  refreshSeconds: 0
```

Langfuse text prompt:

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

- `file` (one of): path to the operator overlay. A relative path resolves against the config file's
  directory; it is unsupported with `COLONIST_CONFIG_B64`.
- `url` (one of): HTTP(S) URL of the overlay. No credentials in the URL and no fragment. `file:` and
  `data:` are rejected.
- `format` (no): `text` (default) reads the body; `langfuse` parses the Langfuse text-prompt JSON
  and rejects chat prompts. Only valid with `url`.
- `basicAuth` (no): `username` and `password`, sent as `Authorization: Basic ...`. Langfuse uses the
  public key as username and the secret key as password.
- `headers` (no): extra request headers for bearer or custom auth. Cannot combine an explicit
  `Authorization` header with `basicAuth`.
- `timeoutMs` (no): URL request timeout. Defaults to 5000; the cap is 30000.
- `maxBytes` (no): raw byte limit before decoding. Defaults to 32768; the hard cap is 65536.
- `refreshSeconds` (no): re-read interval. `0` or absent takes one boot-time snapshot. A positive
  value re-reads periodically and keeps the last good overlay.

The overlay is appended after the base as a second pi-durable section, so it can add roleplay,
persona, tasking, tone, and domain instructions. It cannot grant a capability or relax a runtime
rule; permissions are enforced by code. All sources must be valid UTF-8. A leading BOM is stripped,
line endings are normalized to `\n`, and empty or whitespace-only content is rejected.

A missing, unreadable, empty, invalid, oversize, unauthorized, or timed-out source fails boot with
one actionable line and no listener. A failed refresh after boot keeps the last known good prompt
and logs one warning; it does not stop the listener. Prompt content is never logged, and a redirect
is refused rather than followed so the configured URL stays the only approved destination.

`format: langfuse` calls `GET /api/public/v2/prompts/{name}` with HTTP Basic auth. Langfuse text
prompts return a string `prompt` and a `version`; chat prompts return an array and are rejected. In
this repository Langfuse is a prompt store only, not a tracing backend.

A LiteLLM prompt hub source:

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

The colonist calls `GET /prompts/{promptId}` at the LiteLLM proxy root, derived from
`LITELLM_BASE_URL` with its `/v1` path dropped. `version` becomes the proxy's `.vN` prompt-id
suffix and `environment` becomes the `environment` query parameter; absent, the proxy serves its
latest/default prompt. Auth is the existing `LITELLM_API_KEY`, and the resolved
`prompt_spec.version` and `prompt_spec.environment` are recorded in telemetry.

In LiteLLM 1.110.x this endpoint requires a key with proxy-admin view. A key that only lists
`metadata.prompts` is rejected with HTTP 403; the metadata narrows access but does not replace the
admin check. Verify the key permissions with `curl -H "Authorization: Bearer $LITELLM_API_KEY"
"$LITELLM_ORIGIN/prompts/colonist-roleplay"` before switching a colonist to this source. The source
adds no egress beyond LiteLLM.

### `sessions`

Optional. Omit this block for stateless A2A requests. To persist accepted turns across restarts:

```yaml
sessions:
  storage:
    kind: sqlite
    path: /var/lib/colonist/sessions.sqlite
```

| Field          | Required | Rules                                                                                                                                            |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage.kind` | yes      | `sqlite`.                                                                                                                                        |
| `storage.path` | yes      | Nonblank absolute filesystem path without NUL. The parent directory must already exist and be writable; the database path cannot be a directory. |

The database stores stable A2A task IDs and conversation mappings. WAL/SHM sidecars are kept beside
the database, so its directory must remain writable. Storage errors fail startup; there is no
in-memory fallback. Run only one process per absolute database file: SQLite write serialization is
not scheduler ownership. For Kubernetes activation and CLI `--resume`/`/reply` usage, see
[`deploy/README.md`](../deploy/README.md#colonist-sessions).

### `capabilities`

Optional. Absence or an empty object means text generation only. Each key enables one capability;
a capability's block is validated by that capability's own strict schema.

| Capability | Block                                  | Status in this image                                                                |
| ---------- | -------------------------------------- | ----------------------------------------------------------------------------------- |
| `peers`    | `allow`, `discovery`, `gatewayBaseUrl` | Implemented. Adds the `speak_to_colonist` model tool and the peer prompt directory. |
| `memory`   | must be `{}`                           | Declared, not implemented. Enabling it fails at boot.                               |
| `tools`    | `allow: [read, write, edit, bash]`     | Enables the listed Pi tools.                                                        |
| `mcp`      | `allow: [github, cloudflare]`          | Exposes tools from selected LiteLLM MCP servers.                                    |

Unknown capabilities are rejected. `config check` validates the shape offline. Both
`config explain` and boot reject the unimplemented `memory` capability.

#### `capabilities.mcp`

```yaml
capabilities:
  mcp:
    allow: [github, cloudflare]
```

Omit the block or use `allow: []` for no MCP requests. Use `allow: "*"` for all servers
permitted by the gateway key. Named aliases must be unique and match `[a-z0-9][a-z0-9_]*`.
A wildcard inside a list is invalid.

Register each server in [LiteLLM](https://docs.litellm.ai/docs/mcp_config_reference).
For example, the following belongs in the **proxy** configuration.

```yaml
mcp_servers:
  github:
    url: https://api.githubcopilot.com/mcp/
    transport: http
    extra_headers: [Authorization]
```

Assign the colonist a dedicated virtual key and restrict its allowed MCP servers in
LiteLLM key or team permissions. Verify that a request for an excluded alias is denied
with that key. The colonist selection filters what the model sees. Only the gateway
can enforce authorization against arbitrary requests from the sandbox.

The client uses Streamable HTTP at `/mcp/` on the origin of `LITELLM_BASE_URL`.
Named selections set `x-mcp-servers`. Keep LiteLLM's default `alias-tool` prefix
and separator. Use individual aliases distinct from access group names. Discovery
runs at startup with a 15 second deadline. A named alias returning no tools stops boot.
Restart after changing registrations. Both session modes expose the same tools with
a stable `mcp_` name and a hash of the gateway name to prevent collisions.
Calls time out after 30 seconds. Cancellation cannot undo upstream side effects.
Interrupted calls are unsafe to replay. See [sandbox credentials](sandbox.md#mcp-credentials).

#### `capabilities.peers`

```yaml
capabilities:
  peers:
    allow: "*" # or [researcher, cloudflare-ops]
    discovery:
      litellm: true # default true
      endpoints:
        - name: researcher
          url: http://researcher-colonist.cloud-colony.svc.cluster.local:8080/
          # auth: none              # default: no authorization header
        - name: cloudflare-ops
          url: https://litellm.example.com/a2a/cloudflare-ops
          auth: litellm # only valid when the URL origin is the gateway
        - name: metrics
          url: http://metrics.cloud-colony.svc.cluster.local:8080/
          auth:
            bearerEnv: METRICS_TOKEN
    gatewayBaseUrl: http://litellm.litellm.svc.cluster.local:4000
    discoveryTimeoutMs: 5000
    requestTimeoutMs: 600000
```

Enabling peers adds one model tool, `speak_to_colonist`, and a `## Colony peers` section to the
base prompt when at least one peer is discovered. The model may ask a peer a question or hand it a
self-contained subtask and use the answer in its own reply. The peer receives only the message the
model supplies; it does not see the conversation. The tool runs once per call, is never retried,
and a failure comes back as a tool error the model can read.

| Field                 | Required | Rules                                                                                                                                                               |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow`               | yes      | `"*"` or a non-empty, duplicate-free list of peer names. Each name uses lowercase letters, digits, and hyphens. Applied before discovery and on every send.         |
| `discovery.litellm`   | no       | Read the LiteLLM agent registry (`GET /v1/agents`). Defaults to `true`. `false` disables registry discovery; explicit endpoints still work.                         |
| `discovery.endpoints` | no       | Direct A2A endpoints. Each `url` is the JSON-RPC endpoint; its card is fetched at `<url>/.well-known/agent-card.json`. Names must be unique.                        |
| `endpoints[].auth`    | no       | `none` (default), `litellm`, or `{ bearerEnv: NAME }`. `litellm` is valid only when the URL origin is the gateway origin; `bearerEnv` fails composition when unset. |
| `gatewayBaseUrl`      | no       | HTTP(S) origin. Defaults to the origin of `LITELLM_BASE_URL` with its path dropped.                                                                                 |
| `discoveryTimeoutMs`  | no       | Shared budget for registry discovery and every allowed endpoint card at boot. Defaults to `5000`.                                                                   |
| `requestTimeoutMs`    | no       | Budget for one peer call, combined with the tool invocation's abort signal. Defaults to `600000`.                                                                   |

Name resolution happens in code: the model supplies a peer name, never a URL. The colonist
excludes its own `metadata.id`. A registry peer and an explicit endpoint with the same name are
ambiguous: the name is logged and omitted.

Only reachable peers appear in the prompt. Discovery is best-effort and boot-time only: a failed
registry request, a 403, an unreachable or invalid card, an empty granted set, or an ambiguous name
logs one warning and leaves that peer out; the listener still opens. A non-admin LiteLLM key
receives only the agents granted to it, so an empty registry usually means a missing grant, not an
empty colony.

The registry and `auth: litellm` endpoints reuse `LITELLM_API_KEY` and must share the gateway
origin. `auth: none` sends no authorization header and relies on the network boundary, as the
colonist's own listener does. `auth: { bearerEnv: NAME }` reads the named environment variable;
`config explain` prints the variable name, never its value. A direct endpoint's token never goes to
the gateway, and the LiteLLM key never goes to a direct endpoint.

Each outbound call carries `{"cloud-colony/peer-origin": "<this-colonist>"}`. A turn that arrived
from a peer may call other peers but not the one that asked; the refusal happens before any HTTP
request. This permits `A -> B -> C` and `C -> A`, but not `C -> B`. Longer cycles are accepted for
now; the request timeout bounds each call and every call is logged with caller, target, duration,
and outcome.

`metadata.delegate` was removed. A caller that still sets `params.metadata.delegate` or
`message.metadata.delegate` receives a `RequestMalformedError` explaining that the colonist's model
now decides whether to consult a peer. Send a normal A2A message instead.

## Environment interpolation

A string value may reference environment variables as `${NAME}`. A value that is exactly one
reference is replaced wholesale; a numeric replacement is coerced back to a number, so
`port: ${PORT}` still satisfies the integer schema. References embedded in a longer string are
substituted inline.

A referenced variable that is not set is an error that names it. `config explain` prints any field
whose value came from the environment as `***`, so an interpolated key never reaches a terminal.
Interpolation is convenience for non-secret values; secrets belong in the environment and are
declared by capability manifests, not written into YAML.

## The CLI

Run from the repository root:

```sh
pnpm colonist config check configs/colonist.yaml
pnpm colonist config explain configs/colonist.yaml
pnpm colonist schema                 # JSON schema to stdout
pnpm colonist schema --out schema.json
```

- `config check <path>` parses, interpolates, applies `COLONIST_BASE_URL`, and validates the schema.
  It prints `<path>: valid colonist config.` or one actionable line and exits non-zero.
- `config explain <path>` does the same and then composes the capabilities. It prints the resolved
  config (with environment-derived values masked), the enabled capability ids, the required secret
  names, the required egress as `host:port` pairs, and the prompt source. For a file prompt it
  prints the resolved path; for a URL prompt it prints the prompt egress as `host:port`. Basic-auth
  and header values are always masked. It never reads or fetches the prompt content. It also prints
  the effective model limits and the harness limits. Resolving `auto` needs `GET /model/info`, so
  without a reachable gateway the model line reports `limits unresolved: <reason>` and the command
  still exits 0. It fails on an unimplemented capability or a missing declared secret, exactly as
  boot would.
- `schema` prints the draft 2020-12 JSON schema. The schema cannot express the HTTP(S)-origin
  refinement on `server.baseUrl`/`gatewayBaseUrl`; `config check` enforces it.

## Environment variables

- `COLONIST_CONFIG` — path to the YAML file when no `--config` is passed. `--config` wins when both
  are present.
- `COLONIST_CONFIG_B64` — base64-encoded YAML for a sandbox with no file mount. It is read only when
  neither `--config` nor `COLONIST_CONFIG` is set. The encoded value is limited to 8 KiB, the
  OpenShell environment-value limit. `prompt.file` is rejected because there is no config directory.
- `LITELLM_BASE_URL` — always required. The OpenAI-compatible base URL, including `/v1`.
- `LITELLM_API_KEY` — always required. The colonist's LiteLLM virtual key.
- `COLONIST_BASE_URL` — optional. Replaces `server.baseUrl`.
- `LENS_OTLP_ENDPOINT` — tracing. The Lens OTLP/HTTP endpoint; set it together with
  `LITELLM_TRACING_KEY`.
- `LITELLM_TRACING_KEY` — tracing. The key for the Lens endpoint; set it together with
  `LENS_OTLP_ENDPOINT`.

`pnpm dev` and `pnpm colonist` load the optional root `.env`; existing environment variables take
precedence. `pnpm start` and the container read only the environment they are given. See
[deployment](deployment.md) for how the cluster injects these values.

### Pi tools

Enable individual tools with `capabilities.tools.allow`. For example:

```yaml
capabilities:
  tools:
    allow: [read, write, edit, bash]
```

Tools run in the colonist process environment. Bash can execute commands with the sandbox user permissions.
