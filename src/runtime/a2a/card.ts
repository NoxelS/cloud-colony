import { readFileSync } from "node:fs";
import type { AgentCapabilities, AgentCard } from "@a2a-js/sdk";
import type { Composition } from "../capabilities/compose.js";
import type { CapabilityContributions } from "../capabilities/contract.js";
import type { ColonistConfig } from "../config/load.js";

// The package.json sits three segments above this module in both trees: <root>/src/runtime/a2a
// under tsx and <root>/dist/runtime/a2a in the built image. Read once: a missing manifest must
// fail the process loudly instead of serving a card without a version.
function readPackageVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
  );
  const version =
    typeof manifest === "object" && manifest !== null && "version" in manifest
      ? manifest.version
      : undefined;
  if (typeof version !== "string" || !version)
    throw new Error("Could not read the agent card version: package.json declares none.");
  return version;
}

const packageVersion = readPackageVersion();

function cardName(id: string): string {
  return id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Merge each contribution's flags over the runtime defaults; extensions accumulate in order.
 * The executor rejects streaming, push notifications, and extended cards, so a contribution may
 * only confirm a flag the runtime already serves false. Advertising anything else would put the
 * card ahead of the handler.
 */
function mergeCapabilities(contributions: readonly CapabilityContributions[]): AgentCapabilities {
  const merged: AgentCapabilities = {
    streaming: false,
    pushNotifications: false,
    extendedAgentCard: false,
    extensions: contributions.flatMap((entry) => entry.capabilities?.extensions ?? []),
  };
  for (const entry of contributions) {
    const flags = entry.capabilities;
    if (!flags) continue;
    for (const flag of ["streaming", "pushNotifications", "extendedAgentCard"] as const) {
      const value = flags[flag];
      if (value === undefined) continue;
      if (value !== false) {
        throw new Error(
          `capability '${entry.id}' contributes ${flag}, which this runtime does not implement. ` +
            "The executor rejects streaming, push notifications, and extended agent cards, " +
            "so the card must not advertise them.",
        );
      }
      merged[flag] = value;
    }
  }
  return merged;
}

/**
 * The card the colonist serves, derived from the config and the enabled capabilities. Every value
 * is fixed at boot and every key is written in one order, so the served JSON is byte-stable
 * across runs. `supportedInterfaces` is deliberately absent: the server supplies it from the
 * bound origin.
 */
export function buildAgentCard(input: {
  readonly config: ColonistConfig;
  readonly composition: Composition;
}): Omit<AgentCard, "supportedInterfaces"> {
  const { config, composition } = input;
  const name = cardName(config.metadata.id);
  const description = config.metadata.description;
  const contributedSkills = composition.cardContributions.flatMap((entry) => entry.skills ?? []);
  // The base skill carries the colonist id, so a contribution reusing it would make the card
  // ambiguous. Reject the collision instead of serving two skills under one id.
  const duplicate = contributedSkills.find(({ id }) => id === config.metadata.id);
  if (duplicate) {
    throw new Error(
      `capability skill '${duplicate.id}' collides with the base skill id '${config.metadata.id}'. ` +
        "Skill ids must be unique across the card.",
    );
  }
  const seen = new Set<string>();
  for (const skill of contributedSkills) {
    if (seen.has(skill.id)) {
      throw new Error(
        `Duplicate contributed skill id '${skill.id}'. Skill ids must be unique across the card.`,
      );
    }
    seen.add(skill.id);
  }
  return {
    name,
    description,
    version: config.metadata.version ?? packageVersion,
    provider: undefined,
    capabilities: mergeCapabilities(composition.cardContributions),
    // The listener is unauthenticated: clients authenticate at LiteLLM and the Service stays
    // private, so the card advertises no scheme rather than one callers cannot use.
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    signatures: [],
    skills: [
      {
        id: config.metadata.id,
        name,
        description,
        tags: [],
        examples: [],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
        securityRequirements: [],
      },
      ...contributedSkills,
    ],
  };
}
