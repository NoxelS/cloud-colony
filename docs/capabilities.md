# Capabilities

A capability is one optional power a colonist can enable in config: peer delegation today; memory,
tool calling, and MCP later. Each capability owns its config schema, its secrets, its egress, its
card contributions, and its implementation. The runtime only knows the contract.

The contract lives in
[`src/runtime/capabilities/contract.ts`](../src/runtime/capabilities/contract.ts).
`src/runtime/capabilities/schema.ts` derives the config vocabulary from it and
`src/runtime/capabilities/compose.ts` enables what the config names. Capability implementations
live under `src/runtime/capabilities/<id>/`; peer delegation is in
`src/runtime/capabilities/peers/`.

## The four ids

| Id       | Factory | Block                     | Effect                                                                          |
| -------- | ------- | ------------------------- | ------------------------------------------------------------------------------- |
| `peers`  | yes     | `allow`, `gatewayBaseUrl` | Adds the delegate extension and one `delegate-<peer>` skill per reachable peer. |
| `memory` | no      | must be `{}`              | None. Enabling it fails at boot.                                                |
| `tools`  | no      | must be `{}`              | None. Enabling it fails at boot.                                                |
| `mcp`    | no      | must be `{}`              | None. Enabling it fails at boot.                                                |

`memory`, `tools`, and `mcp` are the pattern for an unimplemented capability: the id is known, the
config schema is declared, and the entry has no factory. Each has a module under
`src/runtime/capabilities/<id>/` that exports only the empty block schema; add the factory there
when the implementation lands. Enabling one composes nothing and throws
`capability '<id>' is not implemented in this image.` before the listener binds. Do not register a
no-op factory to quiet that error; a capability the process does not perform must not appear to
work.

## Add a capability

1. **Create the module.** Put the implementation under `src/runtime/capabilities/<id>/`. Export the
   block schema as a `z.ZodType` and a factory.

   ```ts
   import { z } from "zod";
   import type { Capability } from "../contract.js";

   export const memoryBlock = z.object({ namespace: z.string().min(1) }).strict();

   export function createMemoryCapability(input: {
     config: z.infer<typeof memoryBlock>;
     env: NodeJS.ProcessEnv;
   }): Capability {
     // Build the capability. Do not open a connection: config explain composes too.
     return { id: "memory" };
   }
   ```

2. **Register the id.** Add the literal to `CapabilityId` and to `capabilityIds` in
   `src/runtime/capabilities/contract.ts`. `capabilityIds` is the single source of the config
   vocabulary and the composition order; a new id becomes a valid config key automatically.

3. **Register the entry.** Add it to `entries` in the same file, with a manifest and a factory:

   ```ts
   memory: {
     manifest: {
       id: "memory",
       description: "Persistent memory across conversations.",
       configSchema: memoryBlock,
       secrets: ["MEMORY_TOKEN"],          // environment names, never values
       egress: [{ host: "memory.internal", port: 443 }], // static destinations
       contributes: { skills: [/* ... */] },
     },
     factory: ({ env, config }) =>
       createMemoryCapability({ config: memoryBlock.parse(config.capability), env }),
   },
   ```

   - `secrets` names the environment variables the capability needs. Composition trims each value
     and fails, naming the missing variable, if one is empty.
   - `egress` lists static outbound destinations. A destination that depends on the parsed block is
     returned as `capability.egress` by the factory; composition merges both.
   - `contributes` is what the card gains: skills, and capability flags supported by the executor.

4. **Contribute to the card only what works.** Skill ids must be unique across the card and must not
   equal `metadata.id`; the card builder throws at boot otherwise. A capability may only confirm a
   capability flag as `false`; the executor rejects streaming, push notifications, and extended
   cards, so advertising them would put the card ahead of the handler.

5. **Keep the factory synchronous and network-free.** Composition runs in `config explain` as well
   as at boot. Discovery or the first request belongs to `bootstrap.ts` (see `withPeerSkills`) or to
   the capability's own methods, not to the factory.

6. **Test the contract.** Add cases to
   [`tests/contract/capabilities.test.ts`](../tests/contract/capabilities.test.ts) for the parse,
   the composition, and each failure: an unimplemented id, a missing secret, an unknown option. The
   card path has a test-only registration seam (`compose(..., testEntries)`), so a capability of the
   test's own runs through the real builder instead of a hand-built composition. If the shipped card
   changes, update [`card.golden.json`](../tests/contract/card.golden.json) and
   [`card.contributed.golden.json`](../tests/contract/card.contributed.golden.json) deliberately;
   an unexpected diff there is a contract change.

## Why the contract is static

Ids are a closed TypeScript union and entries are a literal object. There is no directory scan,
dynamic import, or plugin package. That gives the config schema a compile-time vocabulary, keeps
fail-closed behavior possible (an unimplemented id is a known id with no factory), and keeps the
card byte-stable. The trade-off is that adding a capability is a code change and a new image; see
[ADR 0003](adr/0003-static-capabilities.md).

## Checklist

- [ ] `src/runtime/capabilities/<id>/` exports the block schema and the factory.
- [ ] `CapabilityId`, `capabilityIds`, and `entries` are updated.
- [ ] `secrets` and `egress` are declared; block-selected egress is returned by the factory.
- [ ] Card contributions have unique skill ids and no unsupported flags.
- [ ] The factory is synchronous and network-free.
- [ ] A contract test covers success and every fail-closed path.
- [ ] `pnpm check` passes and any golden card change is intentional.
