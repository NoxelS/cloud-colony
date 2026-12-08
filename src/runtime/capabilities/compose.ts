import {
  type Capability,
  type CapabilityContributions,
  type CapabilityEgress,
  type CapabilityId,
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
 * Fail closed with one actionable message at a time. A declared secret that is not set is
 * reported first, because the operator can fix it; then a capability with no factory in this
 * image is reported with its declared reason. The caller never receives a partially enabled
 * colonist, so it never serves a card advertising power the process does not have.
 */
export function compose(
  capabilities: ColonistCapabilities | undefined,
  ctx: ComposeContext,
): Composition {
  const enabled: ComposedCapability[] = [];
  const cardContributions: CapabilityContributions[] = [];
  const requiredSecrets: string[] = [];
  const requiredEgress: CapabilityEgress[] = [];

  for (const id of capabilityIds) {
    const block = capabilities?.[id];
    if (block === undefined) continue;
    const { manifest, factory } = capabilityEntry(id);
    const config = manifest.configSchema.parse(block);

    const missing = (manifest.secrets ?? []).filter((name) => !ctx.env[name]?.trim());
    if (missing.length > 0) {
      throw new Error(
        `capability '${id}' requires ${missing.map((name) => `'${name}'`).join(", ")}. ` +
          "Set them in the process environment, or .env for development.",
      );
    }
    if (!factory) throw new Error(`capability '${id}' is not implemented in this image.`);

    enabled.push({
      id,
      capability: factory({ env: ctx.env, config: { colonist: ctx.config, capability: config } }),
    });
    if (manifest.contributes) cardContributions.push(manifest.contributes);
    requiredSecrets.push(...(manifest.secrets ?? []));
    requiredEgress.push(...(manifest.egress ?? []));
  }

  return { enabled, cardContributions, requiredSecrets, requiredEgress };
}

export type { Capability, CapabilityContributions, CapabilityEgress };
