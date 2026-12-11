import type { AgentCapabilities, AgentSkill } from "@a2a-js/sdk";
import type { z } from "zod";
import { mcpBlock } from "./mcp/index.js";
import { memoryBlock } from "./memory/index.js";
import { createPeersCapability, peersBlock } from "./peers/directory.js";
import { createToolsCapability, toolsBlock } from "./tools/index.js";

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
  /** This colonist's `metadata.id`, when the caller could derive it. Discovery excludes it. */
  readonly colonistId?: string;
  readonly config: {
    readonly colonist: unknown;
    readonly capability: TConfig;
  };
}

export interface Capability {
  readonly id: CapabilityId;
  /**
   * Egress the enabled capability needs, resolved from its config. The manifest cannot carry it:
   * a gateway override is only known once the block is parsed.
   */
  readonly egress?: readonly CapabilityEgress[];
}

export type CapabilityFactory<TConfig = unknown> = (ctx: RuntimeContext<TConfig>) => Capability;

export interface CapabilityEntry {
  readonly manifest: CapabilityManifest;
  /** Absent while a capability is declared but unimplemented in this image: enabling it fails closed. */
  readonly factory?: CapabilityFactory;
}

/**
 * The four ids this image knows. `memory` and `mcp` are declared so the config
 * vocabulary is complete and an operator gets the declared reason instead of a parse error, but
 * they ship without a factory: enabling one fails closed rather than silently no-opping. Their
 * modules hold the empty block schema until the implementation lands.
 */
const entries: Record<CapabilityId, CapabilityEntry> = {
  memory: {
    manifest: {
      id: "memory",
      description: "Persistent memory across conversations. Arrives in a later milestone.",
      configSchema: memoryBlock,
    },
  },
  tools: {
    manifest: {
      id: "tools",
      description: "Use the configured Pi tools.",
      configSchema: toolsBlock,
    },
    factory: ({ config }) => createToolsCapability(toolsBlock.parse(config.capability)),
  },
  mcp: {
    manifest: {
      id: "mcp",
      description: "Model Context Protocol tools. Arrives in a later milestone.",
      configSchema: mcpBlock,
    },
  },
  peers: {
    manifest: {
      id: "peers",
      description:
        "Ask another colonist through the speak_to_colonist tool. Requires LITELLM_API_KEY.",
      configSchema: peersBlock,
      secrets: ["LITELLM_API_KEY"],
    },
    // compose() hands the parsed block and the environment. The factory stays synchronous and
    // network-free: discovery is the caller's, because `config explain` composes too.
    factory: ({ env, config, colonistId }) =>
      createPeersCapability({
        config: peersBlock.parse(config.capability),
        env,
        ...(colonistId ? { self: colonistId } : {}),
      }),
  },
};

export function capabilityEntry(id: CapabilityId): CapabilityEntry {
  return entries[id];
}

export function capabilityManifest(id: CapabilityId): CapabilityManifest {
  return entries[id].manifest;
}
