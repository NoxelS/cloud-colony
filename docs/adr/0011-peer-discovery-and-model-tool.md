# 0011. Peers are discovered in code and called through a model tool

- Status: accepted
- Date: 2026-12-11
- Supersedes: [0005](0005-peers-through-litellm.md)

## Context

ADR 0005 let a caller forward its whole message to a named peer before the colonist's model ran.
That has two problems. The colonist cannot decide mid-task to consult a peer, and the caller must
know which peer to name before the colonist has considered the question.

The replacement is a model-callable tool. A colonist may ask another colonist a question, hand it
a self-contained subtask, or get a second opinion, then use the answer in its own final response.
The caller stays responsible for the answer.

A peer name must never become an arbitrary URL: the model would otherwise be able to reach any host
the process can reach. Names therefore resolve in code to either a LiteLLM agent or an explicitly
configured A2A endpoint.

## Decision

**One model tool.** `speak_to_colonist` takes `peer` and `message`, sends one stateless A2A
`SendMessage`, and returns the peer's text. It runs as a Pi Durable tool task with
`replay: "unsafe"`, because the call has side effects and must not be resent after a crash. The
call is bounded by the tool context's `AbortSignal` combined with
`capabilities.peers.requestTimeoutMs`, is never retried, and a failure returns a tool error the
model can read. Only the model-supplied message travels; conversation history, the original A2A
request, and credentials do not.

**Discovery at boot.** Names come from two sources, resolved concurrently against
`capabilities.peers.discoveryTimeoutMs`:
- the LiteLLM agent registry, `GET <gateway-origin>/v1/agents` with the colonist's key. The
  `agent_name` is the model-facing name and `agent_id` is the `/a2a/<agent_id>` path segment; the
  response's `agent_card_params` supplies description and skills, so the proxy card is not fetched
  again.
- explicit `discovery.endpoints`, which name a direct A2A endpoint and its auth. A card is fetched
  at `<url>/.well-known/agent-card.json` with that endpoint's own auth.

`allow` is `"*"` or a non-empty, duplicate-free list. It is applied before any explicit endpoint is
fetched and again on every send. A registry peer and an explicit endpoint sharing a name are
ambiguous: the name is logged and omitted. `metadata.id` is excluded, because `"*"` would otherwise
discover the colonist itself.

Discovery is best-effort: a failed request, a 403, an unreachable or invalid card, an empty granted
set, or an ambiguous name logs one warning and omits the peer. The listener still opens. When no
peer is available, neither the tool nor the `## Colony peers` prompt section is registered, so the
model is never offered a tool that always fails.

**Credential scoping.** The registry and `auth: litellm` endpoints use `LITELLM_API_KEY` and are
required to share the gateway origin. `auth: none` sends no header and relies on the same network
boundary as the colonist's own listener. `auth: { bearerEnv: NAME }` reads that variable and fails
composition when it is unset. A direct endpoint's token never reaches the gateway, and the LiteLLM
key never reaches a direct endpoint.

**Immediate-caller exclusion.** Every outbound call carries
`{"cloud-colony/peer-origin": "<caller-id>"}` in its A2A request metadata. The receiver persists
that value with the incoming turn and rejects a `speak_to_colonist` call whose `peer` equals it
before any HTTP request. The tool error names the peer and tells the model to choose another peer
or answer directly. This permits `A -> B -> C` and `C -> A`, but not `C -> B`. A chain or a depth
counter is deliberately not persisted, so `A -> B -> C -> A -> B` remains possible; each call is
bounded by the request timeout and is never retried, and every call is logged with caller, target,
duration, and outcome so a runaway chain is visible.

**Card and removal.** The card advertises only the colonist's own skill. The
`cloud-colony/a2a-delegate/v1` extension and the `delegate-<peer>` skills are removed, as is all
`metadata.delegate` forwarding. Old delegate metadata is rejected with an error that points at the
tool; callers send a normal A2A message.

**Prompt.** The base prompt gains a `## Colony peers` directory of reachable peers (name,
description, skills) and says they receive only the supplied message. A turn that arrived from a
peer gains a note naming that peer and forbidding a callback. The tool check is the enforcement;
the note avoids a wasted call.

## Consequences

- The model decides when a peer helps, and the caller no longer needs peer topology. A peer call
  costs a round trip through the peer's own model, inside the caller's turn.
- Names are resolved in code, so a prompt cannot reach an arbitrary URL.
- Registry discovery depends on the key's agent grants; an empty `GET /v1/agents` is reported as a
  possible grant problem rather than an empty colony.
- Direct endpoints add their own `host:port` to capability egress and need a matching Cilium rule.
  They are not reachable until the operator adds it.
- Discovery is boot-only. A peer added after boot needs a restart; periodic rediscovery is out of
  scope.
- Loops are only cut at the immediate requester. A longer cycle can still run until the timeout;
  a chain-aware guard or per-turn budget is future work.
- This is a breaking change for callers that used `metadata.delegate`.
