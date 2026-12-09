import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { z } from "zod";
import type { Capability } from "../contract.js";

export const toolsBlock = z
  .object({
    allow: z
      .array(z.enum(["read", "write", "edit", "bash"]))
      .min(1)
      .refine((names) => new Set(names).size === names.length, "Tool names must be unique."),
  })
  .strict();

export function createToolsCapability(config: z.infer<typeof toolsBlock>) {
  const available = {
    read: createReadTool(),
    write: createWriteTool(),
    edit: createEditTool(),
    bash: createBashTool(),
  };
  return {
    id: "tools" as const,
    allow: config.allow,
    tools: config.allow.map((name) => available[name]),
  };
}

export function isToolsCapability(
  capability: Capability,
): capability is ReturnType<typeof createToolsCapability> {
  return capability.id === "tools";
}
