# 0004. The agent card is derived from config

- Status: accepted
- Date: 2026-12-08

## Context

An A2A agent card is the discovery contract: name, description, version, modes, capability flags,
and skills. With one image serving every colonist, the card cannot be a static file. It also cannot
be composed independently from the runtime, or the card would advertise capabilities the handler
does not serve.

## Decision

`buildAgentCard` derives the card from the validated config and the composed capabilities:
- name is the title-cased `metadata.id`; description is `metadata.description`;
- version is `metadata.version`, or the package version when unset;
- input and output modes are `text/plain`;
- the base skill id is `metadata.id`, plus one skill per enabled capability that contributes one;
  peers contribute no skill, because the model tool is not a card capability;
- capability flags come from contributions, which may only confirm `false`; the executor rejects
  streaming, push notifications, and extended cards;
- `securitySchemes` is empty because the listener does not authenticate; the network boundary and
  LiteLLM do that;
- the server adds `supportedInterfaces` from the bound origin, which is the only value not known
  before listening.

The card is byte-stable for a given config and peer set. The contract test compares it to
`tests/contract/card.golden.json`; an unexpected diff fails CI.

## Consequences

- A config change or capability change changes the card; deployment docs require regenerating the
  LiteLLM `agent_card_params` copy from the served card.
- The card cannot get ahead of the handler: a duplicate skill id or an unsupported flag throws
  before the socket binds.
- Peer topology is not advertised. The card lists only what the handler serves; the model learns
  about reachable peers from its prompt, not from a delegate skill.
