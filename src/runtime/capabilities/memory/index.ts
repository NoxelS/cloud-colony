import { z } from "zod";

/**
 * The `memory` config block. Memory is not implemented in this image yet, so the registry declares
 * the id with this schema and no factory: enabling it fails closed at boot. When the
 * implementation lands, add its factory here and register it in `src/runtime/capabilities/contract.ts`.
 */
export const memoryBlock = z.object({}).strict();
