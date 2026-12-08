import type { AgentSkill } from "@a2a-js/sdk";
import { RequestMalformedError } from "@a2a-js/sdk/errors";
import { z } from "zod";
import type { Capability } from "../contract.js";
import { httpOriginOf, isHttpOrigin, originHint } from "../origin.js";
import { createPeerClient, type PeerClient } from "./client.js";

/** Discovery budget per peer. A slow peer must not hold the listener open. */
const DISCOVERY_TIMEOUT_MS = 5_000;

/**
 * The path LiteLLM routes a peer on, relative to the gateway origin. Issue #9 and the Sisyphus
 * docs both name `/a2a/<agent>`; sisyphus itself is out of scope, so this is the assumed shape.
 * shortcut: assumes the gateway mounts A2A at the origin root, so a subpath-mounted gateway loses
 * its prefix. Upgrade when a deployment needs one.
 */
const A2A_PATH = "a2a";

/** The A2A extension a caller names to delegate. Announced on the card, enforced by `metadata`. */
export const DELEGATE_EXTENSION = {
  uri: "cloud-colony/a2a-delegate/v1",
  description:
    "Set metadata.delegate to an allowlisted peer name to forward the message to that colonist through the LiteLLM gateway.",
  required: false,
  params: undefined,
} as const;

/**
 * The `peers` config block. The allow list is required and non-empty, so a config that enables
 * peers with nothing to call fails at parse time with a readable message.
 *
 * A peer name becomes a URL path segment at the gateway and a skill id on the card, so its shape is
 * checked here rather than discovered later as a 404. `gatewayBaseUrl` overrides the LiteLLM
 * origin, and the refinement requires a bare origin so no path can reach a peer URL.
 */
export const peersBlock = z
  .object({
    allow: z
      .array(
        z
          .string()
          .regex(/^[a-z0-9-]+$/, {
            error:
              "must contain only lowercase letters, digits, and hyphens, because a peer name becomes a URL path segment.",
          })
          .min(1),
      )
      .min(1, { error: "must name at least one peer." }),
    gatewayBaseUrl: z.string().refine(isHttpOrigin, { error: originHint }).optional(),
  })
  .strict();

/** The parsed `peers` block, so the schema and the type cannot drift apart. */
export type PeersConfig = z.infer<typeof peersBlock>;

/** What the peers capability resolves at boot, before any request is made. */
export interface PeersCapability extends Capability {
  readonly allow: readonly string[];
  readonly gateway: URL;
  readonly apiKey: string;
  /** Discover every allowed peer, in allow-list order, so the card never depends on timing. */
  readonly discover: () => Promise<PeerInfo[]>;
  readonly client: PeerClient;
  readonly isAllowed: (peer: string) => boolean;
}

/** What compose() hands the factory: the parsed block and the process environment. */
export interface PeersFactoryContext {
  readonly config: PeersConfig;
  readonly env: NodeJS.ProcessEnv;
}

export interface PeerInfo {
  readonly name: string;
  readonly description: string;
  readonly skills: readonly string[];
}

/** The absolute URL the gateway serves one peer at. */
export function peerUrl(gateway: URL, peer: string, suffix = ""): URL {
  return new URL(`${A2A_PATH}/${peer}${suffix}`, gateway);
}

/**
 * The gateway origin. `gatewayBaseUrl` is already an origin: the config schema rejects any value
 * carrying a path, query, or fragment, so nothing here has to strip one.
 */
function resolveGateway(input: {
  readonly gatewayBaseUrl?: string | undefined;
  readonly baseUrl: string;
}): URL {
  // `LITELLM_BASE_URL` carries `/v1` while `/a2a/<agent>` lives at the origin, so the path is
  // parsed away rather than stripped from the string.
  if (input.gatewayBaseUrl) {
    const gateway = URL.parse(input.gatewayBaseUrl);
    if (!gateway) throw new Error(`${input.gatewayBaseUrl} is not a valid gateway URL.`);
    return gateway;
  }
  return httpOriginOf(input.baseUrl);
}

export function createPeersCapability(input: PeersFactoryContext): PeersCapability {
  const { config } = input;
  const baseUrl = input.env.LITELLM_BASE_URL?.trim();
  const apiKey = input.env.LITELLM_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    throw new Error(
      "capability 'peers' needs LITELLM_BASE_URL and LITELLM_API_KEY to reach the gateway.",
    );
  }
  const gateway = resolveGateway({ gatewayBaseUrl: config.gatewayBaseUrl, baseUrl });
  const allowed = new Set(config.allow);
  const client = createPeerClient({ gateway, apiKey });

  return {
    id: "peers",
    allow: config.allow,
    gateway,
    apiKey,
    // Peer traffic goes to the LiteLLM gateway, which is baseline egress; only an override adds a
    // destination the Cilium policy has to allow.
    ...(config.gatewayBaseUrl ? { egress: [egressOf(gateway)] } : {}),
    isAllowed: (peer: string) => allowed.has(peer),
    client,
    discover: () => discoverPeers(gateway, apiKey, config.allow),
  };
}

/** True when a composed capability is the peers one. The only producer of `PeersCapability`. */
export function isPeersCapability(capability: Capability): capability is PeersCapability {
  return capability.id === "peers";
}

/**
 * Forward one message to an allowlisted peer, or explain why it cannot be. One request, one error:
 * a peer outside the allow list is never retried and never reached directly.
 */
export async function delegateText(
  peers: PeersCapability,
  peer: string,
  text: string,
): Promise<string> {
  if (!peers.isAllowed(peer)) {
    throw new RequestMalformedError(
      `Peer '${peer}' is not in capabilities.peers.allow. Add it to the config to delegate to it.`,
    );
  }
  try {
    return await peers.client.send(peer, text);
  } catch (error) {
    // The peer is unreachable or answered with an error. Report it once; a retry would only repeat
    // the same failure through the same gateway.
    throw new RequestMalformedError(
      `Peer '${peer}' did not answer: ${error instanceof Error ? error.message : "an unknown error."}`,
    );
  }
}

function egressOf(gateway: URL): { host: string; port: number } {
  const port = gateway.port || (gateway.protocol === "https:" ? 443 : 80);
  return { host: gateway.hostname, port: Number(port) };
}

/**
 * Fetch each allowed peer's card through the gateway. A peer that fails is reported and left out;
 * one unreachable peer must not stop the colonist from serving.
 */
async function discoverPeers(
  gateway: URL,
  apiKey: string,
  allow: readonly string[],
): Promise<PeerInfo[]> {
  const discovered: PeerInfo[] = [];
  for (const name of allow) {
    const card = await fetchPeerCard(gateway, apiKey, name);
    if (!card) {
      console.warn(`Peer '${name}' did not answer discovery; it is absent from the card.`);
      continue;
    }
    discovered.push({
      name,
      description: card.description || `Delegate to the ${name} colonist.`,
      skills: (card.skills ?? []).map((skill) => skill.id),
    });
  }
  return discovered;
}

async function fetchPeerCard(
  gateway: URL,
  apiKey: string,
  name: string,
): Promise<{ description?: string; skills?: AgentSkill[] } | undefined> {
  try {
    const response = await fetch(peerUrl(gateway, name, "/.well-known/agent-card.json"), {
      headers: { Authorization: `Bearer ${apiKey}`, "A2A-Version": "1.0" },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    return (await response.json()) as { description?: string; skills?: AgentSkill[] };
  } catch {
    // A timeout or a refused connection is the same outcome for the card: the peer is not reachable.
    return undefined;
  }
}

/** One `delegate-<peer>` skill per reachable peer, in allow-list order. */
export function delegateSkills(peers: readonly PeerInfo[]): AgentSkill[] {
  return peers.map((peer) => ({
    id: `delegate-${peer.name}`,
    name: `Delegate to ${peer.name}`,
    description: peer.description,
    tags: ["delegation"],
    examples: [],
    inputModes: ["text/plain"],
    outputModes: ["text/plain"],
    securityRequirements: [],
  }));
}
