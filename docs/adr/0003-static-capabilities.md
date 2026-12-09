# 0003. A static capability contract instead of dynamic plugin loading

- Status: accepted
- Date: 2026-12-08

## Context

Capabilities are optional powers a config can enable. The runtime must know, before it listens,
which ids exist, what config each accepts, which secrets it needs, what it adds to the card, and
whether it is implemented in this image.

A plugin system (scan a directory, import a package named in config) would make capabilities
independently shippable. It would also introduce code loading from data, an untyped config
vocabulary, card content that depends on the filesystem, and a new supply-chain path. None of those
are needed for in-repo capabilities that ship in the same image.

## Decision

Capabilities are a closed set in code. `src/runtime/capabilities/contract.ts` declares the `CapabilityId` union and the
`capabilityIds` list, and holds a literal `entries` record mapping each id to a manifest and an
optional factory. The config schema, the composition order, and the card contributions all derive
from that record.

An unimplemented capability is a known id with a config schema and no factory. Enabling it throws
before the listener binds. There is no silent no-op.

## Consequences

- Adding a capability is a code change, tests, and a new image. That is deliberate: it is the
  moment the behaviour and its failure modes are reviewed.
- The config schema has a compile-time vocabulary; an unknown id is a parse error that lists the
  valid ids rather than being accepted and ignored.
- `config explain` and boot compose the same entries, so they cannot disagree.
- The three unimplemented placeholder ids (`memory`, `tools`, `mcp`) keep the config vocabulary
  settled while their implementations arrive later.
