# 0005. Peers are reached only through LiteLLM

- Status: superseded by [0011](0011-peer-discovery-and-model-tool.md)
- Date: 2026-12-08

## Context

A colonist may need to delegate a message to another colonist. The obvious implementation is a
direct call to the peer's Service, which requires per-peer network policy, per-peer credentials,
and a trust decision for every pair. It also bypasses the gateway that already holds the model
credentials and the audit trail.

LiteLLM already registers A2A agents and routes them under `/a2a/<agent_name>` with the caller's
virtual key.

## Decision

A colonist reaches peers only through LiteLLM:
- `capabilities.peers.allow` is a required, non-empty, duplicate-free allow list;
- the gateway is the origin of `LITELLM_BASE_URL` with its path dropped, or `gatewayBaseUrl` when
  set;
- discovery is `GET /a2a/<peer>/.well-known/agent-card.json`; delegation is one
  `POST /a2a/<peer>` with the colonist's own key and `A2A-Version: 1.0`;
- a message names a peer through `params.metadata.delegate` (or `message.metadata.delegate`);
- one request, no retry, at most one same-origin redirect that stays within the peer path;
- a name outside the allow list, an unknown peer, or an unreachable peer returns one A2A error.

Discovery is best-effort: concurrent requests against one five-second budget, failures logged and
omitted from the card. A peer's downtime must not stop its callers.

## Consequences

- Peer traffic is authorized, logged, and keyed at LiteLLM; no new per-pair network policy is
  needed, and the colonist needs no egress beyond the gateway unless `gatewayBaseUrl` overrides it.
- LiteLLM is on the request path for every delegation, adding one hop of latency and a dependency.
- A peer's card as seen through the proxy is what this colonist advertises; a stale proxy entry
  shows a stale description, though delegation still uses the entry's URL.
- Direct pod-to-pod calls are not supported, and adding them would be a new decision.

## Superseded

Forwarding a whole message through `metadata.delegate` is gone. ADR 0011 keeps the gateway
routing and credential scoping, and replaces the forwarding path with a model-callable tool plus
explicit-endpoint discovery.
