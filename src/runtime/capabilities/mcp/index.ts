import { z } from "zod";

/**
 * The `mcp` config block. Model Context Protocol tools are not implemented in this image yet, so
 * the registry declares the id with this schema and no factory: enabling it fails closed at boot.
 * When the implementation lands, add its factory here and register it in
 * `src/runtime/capabilities/contract.ts`.
 */
export const mcpBlock = z.object({}).strict();
