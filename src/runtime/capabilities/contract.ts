import type { AgentCapabilities, AgentSkill } from "@a2a-js/sdk";
import { z } from "zod";

export type CapabilityId = "memory" | "tools" | "mcp" | "peers";

export const capabilityIds: readonly CapabilityId[] = ["memory", "tools", "mcp", "peers"];

/** Valid ids as a list, for the error that names what a config may use instead. */
export function describeCapabilityIds(): string {
  return capabilityIds.map((id) => `'${id}'`).join(", ");
}

/** One outbound destination a capability needs beyond the LiteLLM endpoint. */
export interface CapabilityEgress {
  readonly host: string;
  readonly port: number;
}

/** What an enabled capability adds to the agent card. The id names the contributor in errors. */
export interface CapabilityContributions {
  readonly id: CapabilityId;
  readonly skills?: AgentSkill[];
  readonly capabilities?: Partial<AgentCapabilities>;
}

export interface CapabilityManifest<TConfig = unknown> {
  readonly id: CapabilityId;
  readonly description: string;
  readonly configSchema: z.ZodType<TConfig>;
  readonly secrets?: readonly string[];
  readonly egress?: readonly CapabilityEgress[];
  readonly contributes?: Omit<CapabilityContributions, "id">;
}

/** What a factory is handed. The listener is not open yet, so nothing may serve traffic. */
export interface RuntimeContext<TConfig = unknown> {
  readonly env: NodeJS.ProcessEnv;
  readonly config: {
    readonly colonist: unknown;
    readonly capability: TConfig;
  };
}

export interface Capability {
  readonly id: CapabilityId;
}

export type CapabilityFactory<TConfig = unknown> = (ctx: RuntimeContext<TConfig>) => Capability;

export interface CapabilityEntry {
  readonly manifest: CapabilityManifest;
  /** Absent while a capability is declared but unimplemented in this image: enabling it fails closed. */
  readonly factory?: CapabilityFactory;
}

/** Until a capability declares options, its block must be empty rather than silently ignored. */
const emptyBlock = z.object({}).strict();

/**
 * `peers` reaches other colonists through LiteLLM. The allow list is required and non-empty, so a
 * config that enables it with nothing to call fails at parse time with a readable message instead
 * of booting and discovering the gap in #9.
 */
const peersBlock = z
  .object({ allow: z.array(z.string().min(1)).min(1, { error: "must name at least one peer." }) })
  .strict();

/**
 * The four ids this image knows. `memory`, `tools`, and `mcp` are declared so the config
 * vocabulary is complete and an operator gets the declared reason instead of a parse error, but
 * they ship without a factory: enabling one fails closed rather than silently no-opping.
 */
const entries: Record<CapabilityId, CapabilityEntry> = {
  memory: {
    manifest: {
      id: "memory",
      description: "Persistent memory across conversations. Arrives in a later milestone.",
      configSchema: emptyBlock,
    },
  },
  tools: {
    manifest: {
      id: "tools",
      description: "Tool calling. Arrives in a later milestone.",
      configSchema: emptyBlock,
    },
  },
  mcp: {
    manifest: {
      id: "mcp",
      description: "Model Context Protocol tools. Arrives in a later milestone.",
      configSchema: emptyBlock,
    },
  },
  peers: {
    manifest: {
      id: "peers",
      description: "Reach other colonists through LiteLLM. Arrives in #9.",
      configSchema: peersBlock,
    },
  },
};

export function capabilityEntry(id: CapabilityId): CapabilityEntry {
  return entries[id];
}

export function capabilityManifest(id: CapabilityId): CapabilityManifest {
  return entries[id].manifest;
}
