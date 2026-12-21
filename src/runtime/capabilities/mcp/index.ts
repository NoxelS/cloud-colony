import { z } from "zod";
import type { Capability } from "../contract.js";

const alias = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_]*$/u,
    "Use a lowercase LiteLLM alias with letters, digits or underscores.",
  );
export const mcpBlock = z.strictObject({
  allow: z
    .union([
      z.literal("*"),
      z
        .array(alias)
        .refine((names) => new Set(names).size === names.length, "MCP aliases must be unique."),
    ])
    .default([]),
});
export type Selection = z.infer<typeof mcpBlock>["allow"];
export function createMcpCapability(config: unknown) {
  return { id: "mcp" as const, ...mcpBlock.parse(config) };
}
export function isMcpCapability(
  capability: Capability,
): capability is ReturnType<typeof createMcpCapability> {
  return capability.id === "mcp";
}

export function mcpCredentials(allow: Selection, env: NodeJS.ProcessEnv) {
  return Object.keys(env)
    .sort()
    .flatMap((key) => {
      const name = /^MCP_([A-Z0-9][A-Z0-9_]*)_TOKEN$/u.exec(key)?.[1]?.toLowerCase();
      if (!name || !env[key]?.trim() || (allow !== "*" && !allow.includes(name))) return [];
      return [
        {
          name: `mcp_${name}`,
          env_vars: [key],
          required: true,
          auth_style: "bearer",
          header_name: `x-mcp-${name}-authorization`,
          description: `Bearer token for ${name}`,
        },
      ];
    });
}
