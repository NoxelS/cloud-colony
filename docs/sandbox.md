# OpenShell sandbox

Every colonist runs inside an [OpenShell](https://docs.nvidia.com/openshell/latest/) sandbox. The
agent process is inside the boundary; a trusted supervisor outside it decides every outbound
connection and substitutes credentials at egress. The agent holds placeholders, never the real
tokens. This is the required deployment model, not an optional mode.

[`docs/deployment.md`](deployment.md) still describes the Kubernetes Deployment and Cilium base. It
is the rollback path while a sandbox pilot runs. This page is the sandbox contract and the one
setup command.

## What the image changes

The image stays a plain workload: no policy, no credential, no OpenShell component.

| Contract          | Sandbox path                                                                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config            | `COLONIST_CONFIG_B64` carries the YAML as base64 when no `--config`/`COLONIST_CONFIG` file is set. The 8 KiB OpenShell environment limit is enforced before boot. |
| Working directory | `/sandbox`, owned by `1000:1000` and writable. `/app` stays root-owned and read-only.                                                                             |
| Start command     | `node /app/dist/agents/colonist/index.js`. OpenShell ignores the image `CMD`, so the setup supplies it.                                                           |
| Secret            | Supplied by a provider as a placeholder environment variable. `LITELLM_API_KEY` and `LITELLM_TRACING_KEY` are never passed with `--env`.                          |
| Policy            | A separate file passed at sandbox creation. It is not baked into the image.                                                                                       |

`prompt.file` is rejected in a sandbox because there is no mounted config directory. Use
`prompt.url` or `prompt.litellm` instead, or bake the overlay into the image.

The same changes work in a Deployment: `COLONIST_CONFIG_B64` is an alternative to the
ConfigMap mount, and `/sandbox` is writable. The mounted-file path remains the deployment default.

## Setup command

```sh
pnpm colonist sandbox --config configs/colonist.yaml
```

The command loads the config, policy, provider profiles, and secret environment variables, then
creates or converges one sandbox through the pinned `openshell` CLI. It prints the A2A origin:

```text
Created sandbox: colonist
A2A origin: https://<gateway-assigned-host>/
```

Options:

| Option                | Meaning                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `--config <path>`     | Colonist config. Defaults to `$COLONIST_CONFIG` or `configs/colonist.yaml`.                          |
| `--policy <path>`     | OpenShell policy. Default: generated from `LITELLM_BASE_URL` and `LENS_OTLP_ENDPOINT`.               |
| `--profile <path>`    | Provider profile, repeatable. Default: generated LiteLLM profile, plus Lens when tracing is enabled. |
| `--name <name>`       | Sandbox name. Default: `metadata.id`.                                                                |
| `--image <ref>`       | Workload image. Default: `$COLONIST_IMAGE` or `cloud-colony-colonist:local`.                         |
| `--base-url <origin>` | Advertised A2A origin. Default: `server.baseUrl`, or the gateway service URL.                        |
| `--build`             | Build the image with Docker first.                                                                   |
| `--force`             | Recreate even when the config hash matches.                                                          |

The command fails unless the CLI is exactly `0.1.12`. Gateway, supervisor, runtime, chart, and CLI
are one version set; a mixed upgrade fails at sandbox start.

### Default boundary

With no `--policy` and no `--profile`, the setup generates:
- a LiteLLM profile that binds `LITELLM_API_KEY` to the `LITELLM_BASE_URL` host and port, and allows
  the model (`/v1/**`), prompt-hub (`/prompts/**`), and peer (`/a2a/**`) paths that the runtime uses;
- a Lens profile, when `LENS_OTLP_ENDPOINT` and `LITELLM_TRACING_KEY` are both set, that binds the
  tracing key to the trace endpoint;
- a policy with the filesystem baseline, `/sandbox`, `/tmp`, and only the Lens rule. LiteLLM is
  absent on purpose: the profile contributes its own endpoint and credential binding to the
  effective policy. Nothing else is reachable.

Every attached profile must supply the runtime secrets it enables. A missing `LITELLM_API_KEY`, or
a config that interpolates a value the sandbox cannot receive, fails before the gateway is touched.
Non-secret interpolated values can be passed with `--env`; credentials must come from a profile, and
the setup rejects a provider credential passed with `--env`.

The same shapes are committed as examples in
[`configs/sandbox/policy.yaml`](../configs/sandbox/policy.yaml) and
[`configs/sandbox/profiles/`](../configs/sandbox/profiles/). Pass them explicitly when the
boundary is declared in Git:

```sh
pnpm colonist sandbox \
  --config colonists/researcher/colonist.yaml \
  --policy colonists/researcher/policy.yaml \
  --profile colonists/researcher/profiles/litellm.yaml \
  --image ghcr.io/noxels/cloud-colony-colonist@sha256:<digest>
```

A user profile is imported and updated at the gateway. Its ID is prefixed with `colony-`, so two
users cannot collide in one workspace.

## Credential brokering

`LITELLM_API_KEY` exists in the sandbox only as an opaque placeholder. The supervisor substitutes
the real value when the request matches all of:
- an attached provider and the profile endpoint's host, port, and path;
- the credential's declared placement (`auth_style: bearer` on `authorization`);
- the calling binary (`/usr/local/bin/node`);
- the effective policy's L7 rules.

Sending the placeholder to another allowlisted host is refused, not substituted.

A routine re-run does not touch the provider generation, because a running process holds the
previous placeholder. After changing a secret, run `pnpm colonist sandbox --force`: it updates the
provider and recreates the sandbox, so the new process receives the new placeholder. That recreate
is a short outage. Live placeholder rotation without a restart is a later controller feature.

The image never contains a credential, and the generated profile files contain only environment
names. Provider values are passed to the CLI as `--credential KEY` (an environment lookup), so they
never appear in the process arguments or the logs.

## A2A ingress

The setup uses gateway service exposure: `sandbox create --expose <server.port>`, then reads the
URL from `openshell service list -o json`. There is no per-colonist Service and no bridge. The
exposed URL is the A2A origin; register it as the colonist's `agent_card_params.url` in LiteLLM,
and regenerate that entry when the card changes (the card contract is in
[deployment](deployment.md#the-litellm-gateway-contract)).

The gateway assigns the URL after creation, so the colonist cannot know it before the process
starts. The setup handles that without a second deployment:
1. The initial command waits until `/sandbox/colonist.base-url` exists.
2. The setup reads the service URL and writes it to that file.
3. The command exports `COLONIST_BASE_URL` from the file and starts Node.

The first command itself advertises the gateway URL, so the served card is correct. The policy must
make `/sandbox` writable; the default policy does. If `server.baseUrl` is set in the config, the
setup instead verifies it equals the gateway URL and deletes the sandbox on a mismatch.
`--base-url` overrides both and skips the wait, for an external DNS name in front of the gateway.

On Kubernetes, gateway service routing and authentication are deployment settings, covered by the
cluster follow-up. The setup only requires that `openshell service list` returns a URL.

## Lifecycle

The setup stores a SHA-256 of the sandbox spec in the `cloud-colony.dev/config-hash` annotation.
Re-running:
- updates existing profiles in place;
- reuses a `Ready` sandbox whose hash matches and leaves its providers untouched;
- deletes and recreates the sandbox when the config, policy, profile, image, command, port, or
  non-secret environment changes, because OpenShell fixes those at creation;
- with `--force`, also reapplies provider credentials and recreates, for a changed secret.

It refuses to replace a sandbox with the same name that does not carry the
`cloud-colony.dev/managed-by=colonist-sandbox` label, so a name collision cannot delete someone
else's sandbox.

A recreate is a short outage. The colonist is stateless, so no workspace state is lost that
matters.

## Prerequisites and verification

- `openshell` 0.1.12 on `PATH`, or `OPENSHELL_BIN` pointing at it.
- A gateway with the Docker driver for local development, or the Kubernetes driver for a cluster.
- `LITELLM_BASE_URL` including `/v1`, and `LITELLM_API_KEY` in the process environment (or the
  root `.env`, which `pnpm colonist` loads).
- Docker when using `--build` or `pnpm check:sandbox`.

Local smoke test, when the environment supports it:

```sh
pnpm check:sandbox
```

It builds the image, creates the sandbox, fetches the card and probes, sends one `SendMessage`,
proves the real key is not in the sandbox environment, and proves an unlisted host is denied. It
needs a reachable LiteLLM and a working Docker gateway; it is not part of `pnpm check`.

Manual checks:

```sh
openshell sandbox exec <name> --no-login-shell -- sh -c 'env'   # placeholder, not the token
openshell sandbox get <name> -o json                            # phase, policy, endpoint status
openshell logs <name>                                           # policy decisions
```

## Limits

- No CRD or controller: one command converges one sandbox, and the caller owns the invocation.
  Deleting the sandbox does not delete the gateway profiles or provider instances it created;
  removing a profile from the command leaves the old gateway records behind. Delete them
  explicitly when retiring a colonist.
- Static environment credentials only; token-grant and refresh profiles are out of scope.
- `prompt.file` is unsupported; a `prompt.url` source needs an explicit `--policy` with that
  destination, and the setup refuses one without it.
- The config is limited to about 6 KiB of YAML by the 8 KiB environment value; use a mounted file
  if it grows.
- The gateway is a single point of failure until it runs with PostgreSQL and multiple replicas.
- The local 0.1.10 gateway on this machine failed at supervisor startup; a pinned 0.1.12 stack is
  required before treating the smoke test as a result.

### MCP credentials

Set `LITELLM_API_KEY` in the operator environment. For a registered server requiring
a per-user bearer token, set `MCP_GITHUB_TOKEN` for alias `github`, for example.
Supply the token without the bearer prefix. Never put tokens in colonist YAML or
`--env`. Only export tokens intended for this colonist. Wildcard selection includes
every matching `MCP_<ALIAS>_TOKEN` variable. No upstream variable is needed when
LiteLLM manages the credentials.

With MCP selected, the generated provider profile adds GET, POST and DELETE on
`/mcp/` at the LiteLLM host. It binds the key to `authorization` and the upstream
placeholder to [LiteLLM's server-specific header](https://docs.litellm.ai/docs/mcp/),
for example `x-mcp-github-authorization`. Custom profiles must supply the same
rules and bearer credentials. Do not grant direct egress to upstream servers.
Use `--force` when rotating provider values. Interactive OAuth and refresh are unsupported.

Before using live tokens, test with disposable credentials and an upstream that
checks the received bearer value. Verify the process sees only placeholders and
the upstream receives only its own token. Profile lint alone cannot verify substitution.
OpenShell 0.1.12 requires a Docker kernel with Landlock ABI v3 or newer.
