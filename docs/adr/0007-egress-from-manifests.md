# 0007. Egress is derived from capability manifests

- Status: accepted
- Date: 2026-12-08

## Context

The colonist starts with no internet egress. Each capability potentially needs an outbound
destination; the cluster enforces that with a Cilium policy written by hand in `deploy/`. If the
policy and the capability set drift, either traffic is silently dropped or a destination is opened
that nothing needs.

The manifest already describes what a capability requires. The parsed config may add a destination
that only exists at runtime, such as a peer gateway override.

## Decision

Egress has two sources, merged by composition:
- static destinations from the capability manifest (`egress: [{ host, port }]`);
- config-selected destinations returned by the capability (`capability.egress`), which is why the
  manifest alone cannot carry the full set.

`pnpm colonist config explain` prints the merged set as `host:port`. The shipped Cilium policy
mirrors the baseline: LiteLLM on 4000, Lens on 4318, and cluster DNS on 53, with no FQDN, CIDR, or
entity destinations other than DNS.

The policy itself is static. Nothing generates Kubernetes YAML from the registry today.

## Consequences

- A capability author must declare egress, and the deployment owner must add the matching rule.
  Both are reviewable in one PR each.
- `pnpm check:deploy` asserts the exact egress set, so widening the policy fails until the test and
  the docs are updated on purpose.
- Peer calls through the LiteLLM registry add nothing beyond the gateway. A `gatewayBaseUrl`
  override or a direct `capabilities.peers.discovery.endpoints` entry adds a destination, and
  `config explain` names it.
- A future generator that renders policy from `config explain` output is possible, but it is not
  part of this milestone.
