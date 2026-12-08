import { z } from "zod";
import {
  type CapabilityId,
  capabilityIds,
  capabilityManifest,
  describeCapabilityIds,
} from "./contract.js";

/** Each id maps to its own strict config schema; an id outside the known set is rejected. */
export const capabilitiesSchema = z
  .object(
    Object.fromEntries(
      capabilityIds.map((id) => [id, capabilityManifest(id).configSchema.optional()]),
    ) as Record<CapabilityId, z.ZodOptional<z.ZodType>>,
  )
  .strict()
  .meta({
    description:
      "Capabilities this colonist enables. Absence or an empty object means text generation only.",
  });

export type ColonistCapabilities = z.infer<typeof capabilitiesSchema>;

/**
 * Zod reports an unrecognized key as `Unrecognized key: "bogus"`, which does not say which ids
 * are valid. This block names them instead.
 */
export function describeCapabilitiesError(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      const at = path ? `${path}: ` : "";
      // The top-level config reports the whole `capabilities` block, so the path alone identifies it.
      if (issue.code !== "unrecognized_keys" || path !== "capabilities")
        return `${at}${issue.message}`;
      const unknown = issue.keys.filter((key) => !capabilityIds.includes(key as CapabilityId));
      if (unknown.length === 0) return `${at}${issue.message}`;
      return `${at}unknown capability ${unknown.map((key) => `'${key}'`).join(", ")}. Valid capabilities are ${describeCapabilityIds()}.`;
    })
    .join("; ");
}
