import { z } from "zod";
import {
  type Capability,
  type CapabilityContributions,
  type CapabilityEgress,
  type CapabilityEntry,
  type CapabilityId,
  type CapabilityManifest,
  capabilityEntry,
  capabilityIds,
} from "./contract.js";
import type { ColonistCapabilities } from "./schema.js";

export interface ComposedCapability {
  readonly id: CapabilityId;
  readonly capability: Capability;
}

export interface Composition {
  readonly enabled: readonly ComposedCapability[];
  readonly cardContributions: readonly CapabilityContributions[];
  readonly requiredSecrets: readonly string[];
  readonly requiredEgress: readonly CapabilityEgress[];
}

export interface ComposeContext {
  readonly env: NodeJS.ProcessEnv;
  readonly config: unknown;
}

/**
 * Enable each configured capability in `capabilityIds` order, so the result never depends on the
 * key order of the YAML mapping.
 *
 * Fail closed with one actionable message at a time, in the order an operator can act on it: a
 * capability with no factory in this image is reported first, because exporting a secret cannot
 * make it work; then a declared secret that is not set is reported by name. The caller never
 * receives a partially enabled colonist, so it never serves a card advertising power the process
 * does not have.
 *
 * `testEntries` is a test-only seam: a contract test registers a capability of its own so the
 * card builder runs against a real composition instead of a hand-built `Composition` that would
 * drift from this path. Production never passes it, and a registered id is invisible to the
 * config schema, so no config can enable it.
 */
export function compose(
  capabilities: ColonistCapabilities | undefined,
  ctx: ComposeContext,
  testEntries?: ReadonlyMap<CapabilityId, CapabilityEntry>,
): Composition {
  const enabled: ComposedCapability[] = [];
  const cardContributions: CapabilityContributions[] = [];
  const requiredSecrets: string[] = [];
  const requiredEgress: CapabilityEgress[] = [];
  // Only the id is read, and only so peer discovery can leave this colonist out. It is not
  // validated here: the config schema already parsed it.
  const colonistId = colonistIdOf(ctx.config);

  for (const id of capabilityIds) {
    const block = capabilities?.[id];
    if (block === undefined) continue;
    const { manifest, factory } = capabilityEntry(id);
    const config = manifest.configSchema.parse(block);

    if (!factory) throw new Error(`capability '${id}' is not implemented in this image.`);

    assertSecretsSet(id, manifest, ctx.env);

    const capability = factory({
      env: ctx.env,
      ...(colonistId ? { colonistId } : {}),
      config: { colonist: ctx.config, capability: config },
    });
    enabled.push({ id, capability });
    if (manifest.contributes) cardContributions.push({ ...manifest.contributes, id });
    requiredSecrets.push(...(manifest.secrets ?? []));
    // The manifest states the static destinations; a capability may add one its config selects,
    // which only exists once the block is parsed.
    requiredEgress.push(...(manifest.egress ?? []), ...(capability.egress ?? []));
  }

  // Test-only capabilities compose after the shipped ones, in insertion order. The id type is
  // the test's responsibility; it declares a CapabilityId it owns (see the card contract test).
  for (const [id, { manifest, factory }] of testEntries ?? []) {
    if (!factory) throw new Error(`capability '${id}' is not implemented in this image.`);

    assertSecretsSet(id, manifest, ctx.env);

    enabled.push({
      id,
      capability: factory({
        env: ctx.env,
        ...(colonistId ? { colonistId } : {}),
        config: { colonist: ctx.config, capability: {} },
      }),
    });
    if (manifest.contributes) cardContributions.push({ ...manifest.contributes, id });
    requiredSecrets.push(...(manifest.secrets ?? []));
    requiredEgress.push(...(manifest.egress ?? []));
  }

  return { enabled, cardContributions, requiredSecrets, requiredEgress };
}

/** Read `metadata.id` from an already validated config without naming the config type here. */
function colonistIdOf(config: unknown): string | undefined {
  const parsed = z.object({ metadata: z.object({ id: z.string().min(1) }) }).safeParse(config);
  return parsed.success ? parsed.data.metadata.id : undefined;
}

/**
 * Fail when a capability declares an environment secret that is not set, naming it. Exported so a
 * test can drive the check with a declaration of its own instead of shipping a secret that no
 * capability implements.
 */
export function assertSecretsSet(
  id: CapabilityId,
  manifest: Pick<CapabilityManifest, "secrets">,
  env: NodeJS.ProcessEnv,
): void {
  const missing = (manifest.secrets ?? []).filter((name) => !env[name]?.trim());
  if (missing.length === 0) return;
  throw new Error(
    `capability '${id}' requires ${missing.map((name) => `'${name}'`).join(", ")}. ` +
      "Set them in the process environment, or .env for development.",
  );
}

export type { Capability, CapabilityContributions, CapabilityEgress };
