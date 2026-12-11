import type { AgentSkill } from "@a2a-js/sdk";
import { A2AError, RequestMalformedError } from "@a2a-js/sdk/errors";
import { z } from "zod";
import { httpOriginOf, isHttpOrigin, originHint } from "../../utils/origin.js";
import type { Capability } from "../contract.js";
import { createPeerClient, PEER_NAME, type PeerClient, peerRequest, peerUrl } from "./client.js";

const CARD_PATH = "/.well-known/agent-card.json";

/** The A2A extension a caller names to delegate. Announced on the card, enforced by `metadata`. */
export const DELEGATE_EXTENSION = {
  uri: "cloud-colony/a2a-delegate/v1",
  description:
    "Set params.metadata.delegate to an allowlisted peer name to forward the message to that colonist through the LiteLLM gateway.",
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
          .regex(PEER_NAME, {
            error:
              "must contain only lowercase letters, digits, and hyphens, because a peer name becomes a URL path segment.",
          })
          .min(1),
      )
      .min(1, { error: "must name at least one peer." })
      // Two entries for one peer would contribute two `delegate-<peer>` skills, which the card
      // rejects as a duplicate id at boot. Fail here, where the config is still the operator's.
      .refine((names) => new Set(names).size === names.length, {
        error:
          "must not name the same peer twice, because each peer contributes one delegate skill.",
      }),
    gatewayBaseUrl: z.string().refine(isHttpOrigin, { error: originHint }).optional(),
    discoveryTimeoutMs: z
      .number()
      .int()
      .min(1, { error: "must be at least 1 ms." })
      .default(5_000)
      .meta({
        description:
          "Shared budget for fetching every allowed peer's card at boot. Defaults to 5 seconds so the listener opens inside the liveness window.",
      }),
    requestTimeoutMs: z
      .number()
      .int()
      .min(1, { error: "must be at least 1 ms." })
      .default(600_000)
      .meta({
        description:
          "Budget for one delegated message. A peer runs its own model request, so the default matches the local stream timeout.",
      }),
  })
  .strict();

/** The parsed `peers` block, so the schema and the type cannot drift apart. */
export type PeersConfig = z.infer<typeof peersBlock>;

/**
 * The parts of a peer's card this colonist advertises. Anything else in the card is ignored.
 *
 * LiteLLM 1.110.x forwards the configured `agent_card_params` verbatim, and that example omits
 * `supportedInterfaces`, so the field is type-checked only when present rather than required.
 */
const cardSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    skills: z.array(z.object({ id: z.string().min(1), name: z.string() }).loose()).default([]),
    supportedInterfaces: z.array(z.unknown()).optional(),
  })
  .loose();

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

/** Where a caller asked for a peer: the documented request metadata first, the message as a fallback. */
export type DelegateRequest =
  | { readonly kind: "none" }
  | { readonly kind: "peer"; readonly peer: string }
  | { readonly kind: "invalid"; readonly reason: string };

export function delegateFrom(
  requestMetadata: Record<string, unknown> | undefined,
  messageMetadata: Record<string, unknown> | undefined,
): DelegateRequest {
  const value = requestMetadata?.delegate ?? messageMetadata?.delegate;
  if (value === undefined) return { kind: "none" };
  if (typeof value !== "string" || !PEER_NAME.test(value)) {
    return {
      kind: "invalid",
      reason: "metadata.delegate must name a peer using lowercase letters, digits, and hyphens.",
    };
  }
  return { kind: "peer", peer: value };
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
  const client = createPeerClient({
    gateway,
    apiKey,
    timeoutMs: config.requestTimeoutMs,
  });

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
    discover: () => discoverPeers(gateway, apiKey, config.allow, config.discoveryTimeoutMs),
  };
}

/** True when a composed capability is the peers one. The only producer of `PeersCapability`. */
export function isPeersCapability(capability: Capability): capability is PeersCapability {
  return capability.id === "peers";
}

/** Validate a delegation target before any request is admitted or sent. */
export function assertAllowedPeer(peers: PeersCapability, peer: string): void {
  if (!PEER_NAME.test(peer) || !peers.isAllowed(peer)) {
    throw new RequestMalformedError(
      `Peer '${peer}' is not in capabilities.peers.allow. Add it to the config to delegate to it.`,
    );
  }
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
  assertAllowedPeer(peers, peer);
  try {
    return await peers.client.send(peer, text);
  } catch (error) {
    // An A2A error already names the peer and the rule it broke; wrapping it would restate both.
    if (error instanceof A2AError) throw error;
    // The peer is unreachable or answered with an error. Report it once; a retry would only repeat
    // the same failure through the same gateway.
    const reason = error instanceof Error ? error.message : "an unknown error";
    throw new RequestMalformedError(`Peer '${peer}' did not answer: ${reason}.`);
  }
}

function egressOf(gateway: URL): { host: string; port: number } {
  const port = gateway.port || (gateway.protocol === "https:" ? 443 : 80);
  return { host: gateway.hostname, port: Number(port) };
}

/** A discovered peer, or why it is absent from the card. */
type Discovery =
  | { readonly card: { readonly description: string; readonly skills: readonly string[] } }
  | { readonly reason: string };

/**
 * Fetch each allowed peer's card through the gateway, concurrently and against one deadline.
 * Fetches share the budget, so a peer that hangs costs it once instead of once per peer: the
 * listener has to open inside the deployment's liveness window (initialDelay 5s, three 10s
 * periods). A peer that fails is reported and left out; one unreachable peer must not stop the
 * colonist from serving, and the order of the allow list is preserved so the card is byte-stable.
 */
async function discoverPeers(
  gateway: URL,
  apiKey: string,
  allow: readonly string[],
  timeoutMs: number,
): Promise<PeerInfo[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const outcomes = await Promise.all(
    allow.map((name) => fetchPeerCard(gateway, apiKey, name, signal)),
  );
  return allow.flatMap((name, index) => {
    const outcome = outcomes[index];
    if (!outcome) return [];
    if ("card" in outcome) return [{ name, ...outcome.card }];
    console.warn(`Peer '${name}' is absent from the card: ${outcome.reason}.`);
    return [];
  });
}

async function fetchPeerCard(
  gateway: URL,
  apiKey: string,
  name: string,
  signal: AbortSignal,
): Promise<Discovery> {
  let response: Response;
  try {
    response = await peerRequest(
      peerUrl(gateway, name, CARD_PATH),
      { headers: { Authorization: `Bearer ${apiKey}`, "A2A-Version": "1.0" }, signal },
      "GET",
    );
  } catch (error) {
    // Already a failure class or a redirect refusal, never a header value.
    return { reason: error instanceof Error ? error.message : "could not be reached" };
  }
  if (!response.ok) return { reason: `answered with HTTP ${response.status}` };
  const card = cardSchema.safeParse(await response.json().catch(() => undefined));
  if (!card.success) return { reason: "did not return an agent card" };
  return {
    card: {
      description: card.data.description ?? `Delegate to the ${name} colonist.`,
      skills: card.data.skills.map((skill) => skill.id),
    },
  };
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
