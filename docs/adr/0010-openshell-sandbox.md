# 0010. Colonists run in an OpenShell sandbox with brokered credentials

- Status: accepted
- Date: 2026-12-09

## Context

The Deployment and Cilium policy put the colonist on the cluster network with a read-only
filesystem and an injected `LITELLM_API_KEY`. The network boundary is the only thing between the
agent and any destination Cilium allows, and the model key is readable by the agent process. The
milestone makes the trust boundary user-declarable in Git and removes the tokens from the agent.

OpenShell puts the agent inside a sandbox and a trusted supervisor outside it. The supervisor
resolves DNS, evaluates per-request policy, and substitutes provider placeholders at egress. The
sandbox has no ConfigMap or Secret mount, and the image `CMD` is not used.

## Decision

- The config is delivered as `COLONIST_CONFIG_B64`, one base64 environment value under OpenShell's
  8 KiB limit. The mounted-file path remains for the Deployment.
- The image working directory is `/sandbox`, writable by `1000:1000`; `/app` stays root-owned. The
  setup passes `/usr/local/bin/node /app/dist/agents/colonist/index.js` explicitly.
- One command, `pnpm colonist sandbox`, converges the sandbox through the pinned 0.1.12 CLI. It
  imports profiles, creates or updates provider instances, creates the sandbox, and prints the A2A
  origin.
- The default boundary is a generated LiteLLM profile that binds `LITELLM_API_KEY` to the model
  gateway, an optional Lens profile for the tracing key, and a policy with the filesystem baseline
  plus Lens egress. Provider profiles contribute their own destinations; anything else is denied.
- A2A ingress is gateway service exposure. No per-colonist Service or bridge is added in this
  milestone. The gateway assigns the URL; the setup writes it to `/sandbox/colonist.base-url` and
  the initial command exports it as `COLONIST_BASE_URL`, so the served card advertises the real
  origin.
- A spec hash in a sandbox annotation makes re-runs converge. Config, policy, profile, image,
  command, port, and non-secret environment changes recreate the sandbox. A routine re-run leaves
  the provider generation alone; `--force` reapplies credentials and recreates, which is the
  rotation path in this milestone.

## Consequences

- The agent can read a placeholder, not the model key or the tracing key. A placeholder sent to a
  host other than its bound endpoint is refused by the supervisor.
- The config size is bounded by an environment value; a colonist with a larger config needs a
  mounted file, which the sandbox driver does not provide in this milestone.
- `prompt.file` cannot work in a sandbox. URL and LiteLLM prompt sources can.
- A recreate is a short outage. There is no declarative image update and no controller: the setup
  command is the writer.
- Only static environment credentials are supported. Token-grant and refresh profiles remain a
  later addition.
- The Deployment and Cilium base stay in Git as the rollback path until the sandbox has served
  traffic for a week.
