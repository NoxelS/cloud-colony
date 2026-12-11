import { z } from "zod";
import { httpOriginOf, isHttpOrigin, originHint } from "../../utils/origin.js";
import type { Capability } from "../contract.js";
import {
  PEER_NAME,
  type PeerAuth,
  peerAuthHeaders,
  peerCardUrl,
  peerRequest,
  peerUrl,
  sendPeerMessage,
} from "./client.js";

/** Where a discovered peer answers: a LiteLLM agent id or a direct A2A endpoint. */
export type PeerDestination =
  | { readonly kind: "gateway"; readonly agentId: string }
  | { readonly kind: "endpoint"; readonly url: URL };

/**
 * One peer name resolved in code. The model names a peer; it never supplies a URL, so every
 * outbound destination comes from this structure.
 */
export interface PeerTarget {
  readonly name: string;
  readonly description: string;
  readonly skills: readonly string[];
  readonly destination: PeerDestination;
  readonly auth: PeerAuth;
}

const peerNameSchema = z.string().regex(PEER_NAME, {
  error:
    "must contain only lowercase letters, digits, and hyphens, because a peer name becomes a URL path segment.",
});

const authSchema = z
  .union([
    z.literal("none"),
    z.literal("litellm"),
    z
      .object({
        bearerEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
          error: "must name an environment variable.",
        }),
      })
      .strict(),
  ])
  .default("none")
  .meta({
    description:
      "How the endpoint authenticates: none, the colonist's LiteLLM key (only at the gateway origin), or a bearer token read from the named environment variable.",
  });

/** An A2A endpoint is a bare HTTP(S) URL; a query or fragment would break the card path. */
function isEndpointUrl(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

const endpointSchema = z
  .object({
    name: peerNameSchema,
    url: z.string().refine(isEndpointUrl, {
      error:
        "must be an HTTP or HTTPS URL without credentials, a query, or a fragment, for example http://researcher:8080/.",
    }),
    auth: authSchema,
  })
  .strict();

/**
 * The `peers` config block.
 *
 * `allow` is either the wildcard or a non-empty, duplicate-free list, so a config that enables
 * peers with nothing to call fails at parse time. `allow` names peers, never URLs: name resolution
 * happens in code. `auth: litellm` is validated at composition time because only then is the
 * gateway origin known from `LITELLM_BASE_URL` or `gatewayBaseUrl`.
 */
export const peersBlock = z
  .object({
    allow: z
      .union(
        [
          z.literal("*"),
          z
            .array(peerNameSchema.min(1))
            .min(1, { error: "must name at least one peer." })
            .refine((names) => new Set(names).size === names.length, {
              error: "must not name the same peer twice.",
            }),
        ],
        {
          error: 'must be "*" or a non-empty, duplicate-free list of peer names.',
        },
      )
      .meta({
        description:
          'Peer names the model may call, or "*" for every discovered peer. Applied before discovery and on every send.',
      }),
    discovery: z
      .object({
        litellm: z.boolean().default(true).meta({
          description:
            "Read GET /v1/agents from the LiteLLM agent registry. Defaults to true; explicit endpoints still work when false.",
        }),
        endpoints: z
          .array(endpointSchema)
          .default([])
          .refine(
            (endpoints) => new Set(endpoints.map(({ name }) => name)).size === endpoints.length,
            {
              error: "must not name the same endpoint twice.",
            },
          )
          .meta({
            description:
              "Direct A2A endpoints. Each URL is the JSON-RPC endpoint; the card is fetched one segment below it.",
          }),
      })
      .strict()
      .default({ litellm: true, endpoints: [] })
      .meta({
        description: "Where peers come from: the LiteLLM registry, explicit endpoints, or both.",
      }),
    gatewayBaseUrl: z.string().refine(isHttpOrigin, { error: originHint }).optional(),
    discoveryTimeoutMs: z
      .number()
      .int()
      .min(1, { error: "must be at least 1 ms." })
      .default(5_000)
      .meta({
        description:
          "Shared budget for registry discovery and every allowed endpoint card at boot. Defaults to 5 seconds so the listener opens inside the liveness window.",
      }),
    requestTimeoutMs: z
      .number()
      .int()
      .min(1, { error: "must be at least 1 ms." })
      .default(600_000)
      .meta({
        description:
          "Budget for one peer call. A peer runs its own model request, so the default matches the local stream timeout.",
      }),
  })
  .strict();

/** The parsed `peers` block, so the schema and the type cannot drift apart. */
export type PeersConfig = z.infer<typeof peersBlock>;

/** One explicit endpoint after parsing. */
export type PeerEndpointConfig = PeersConfig["discovery"]["endpoints"][number];

/**
 * The parts of a peer's card this colonist advertises. Anything else in the card is ignored.
 *
 * LiteLLM 1.110.x forwards the configured `agent_card_params` verbatim, and that example omits
 * `supportedInterfaces`, so the field is type-checked only when present rather than required.
 */
const cardSkills = z
  .array(z.object({ id: z.string().min(1), name: z.string().optional() }).loose())
  .nullish()
  .transform((skills) => skills ?? []);

const cardSchema = z
  .object({
    name: z.string().min(1).optional(),
    description: z.string().nullish(),
    skills: cardSkills,
    supportedInterfaces: z.array(z.unknown()).optional(),
  })
  .loose();

/**
 * One `AgentResponse` from `GET /v1/agents`. `enabled` is optional because the endpoint has
 * returned entries without it; an absent flag means enabled. `agent_id` is the gateway path
 * segment, `agent_name` is the name the model uses.
 */
const registryAgentSchema = z
  .object({
    agent_id: z.string().min(1),
    agent_name: z.string().min(1),
    enabled: z.boolean().optional(),
    agent_card_params: z
      .object({
        description: z.string().nullish(),
        skills: z
          .array(z.object({ id: z.string().min(1) }).loose())
          .nullish()
          .transform((skills) => skills ?? []),
      })
      .loose()
      .nullish(),
  })
  .loose();

/** What the peers capability resolves at boot, before any request is made. */
export interface PeersCapability extends Capability {
  /** This colonist's own `metadata.id`, excluded from discovery. */
  readonly self: string | undefined;
  readonly allow: readonly string[] | "*";
  readonly gateway: URL;
  /** Discover every allowed peer. Never throws; failures are logged and omitted. */
  readonly discover: () => Promise<PeerTarget[]>;
  readonly isAllowed: (peer: string) => boolean;
  /** The URL and headers one target uses. */
  readonly endpointOf: (target: PeerTarget) => { url: URL; headers: Record<string, string> };
  /** One message to one resolved target. Never retried. */
  readonly send: (
    target: PeerTarget,
    text: string,
    call: { readonly caller: string; readonly signal?: AbortSignal },
  ) => Promise<string>;
}

/** What compose() hands the factory: the parsed block and the process environment. */
export interface PeersFactoryContext {
  readonly config: PeersConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly self?: string;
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

function egressOf(url: URL): { host: string; port: number } {
  const port = url.port || (url.protocol === "https:" ? 443 : 80);
  return { host: url.hostname, port: Number(port) };
}

/** Deduplicate destinations so `config explain` prints one line per host and port. */
function uniqueEgress(entries: readonly { host: string; port: number }[]) {
  const seen = new Set<string>();
  return entries.filter(({ host, port }) => {
    const key = `${host}:${port}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Validate what only composition can know: the gateway origin, endpoint auth, and the egress the
 * selected endpoints add. Composition stays synchronous and network-free.
 */
export function createPeersCapability(input: PeersFactoryContext): PeersCapability {
  const { config, env } = input;
  const baseUrl = env.LITELLM_BASE_URL?.trim();
  const apiKey = env.LITELLM_API_KEY?.trim();
  if (!baseUrl || !apiKey) {
    throw new Error(
      "capability 'peers' needs LITELLM_BASE_URL and LITELLM_API_KEY to reach the gateway.",
    );
  }
  const gateway = resolveGateway({ gatewayBaseUrl: config.gatewayBaseUrl, baseUrl });
  const endpoints = config.discovery.endpoints;

  for (const [index, endpoint] of endpoints.entries()) {
    const url = URL.parse(endpoint.url);
    if (!url) {
      // Unreachable for a parsed config, but a clear failure beats a later undefined URL.
      throw new Error(`capabilities.peers.discovery.endpoints.${index}.url is not a URL.`);
    }
    if (endpoint.auth === "litellm" && url.origin !== gateway.origin) {
      throw new Error(
        `capabilities.peers.discovery.endpoints.${index}.auth: 'litellm' is only valid when the endpoint origin is the gateway origin (${gateway.origin}), not ${url.origin}.`,
      );
    }
    if (typeof endpoint.auth === "object") {
      if (!env[endpoint.auth.bearerEnv]?.trim()) {
        throw new Error(
          `capabilities.peers.discovery.endpoints.${index}.auth.bearerEnv: ${endpoint.auth.bearerEnv} is not set in the process environment.`,
        );
      }
    }
  }

  const allow = config.allow;
  const allowed = (peer: string): boolean => allow === "*" || allow.includes(peer);
  const endpointOf = (target: PeerTarget) => {
    const url =
      target.destination.kind === "gateway"
        ? peerUrl(gateway, target.destination.agentId)
        : target.destination.url;
    return {
      url,
      headers: peerAuthHeaders({ auth: target.auth, apiKey, env }),
    };
  };

  return {
    id: "peers",
    self: input.self,
    allow,
    gateway,
    // Peer traffic goes to the LiteLLM gateway, which is baseline egress; an override or a direct
    // endpoint adds a destination the Cilium policy has to allow.
    egress: uniqueEgress([
      ...(config.gatewayBaseUrl ? [egressOf(gateway)] : []),
      // A gateway-origin endpoint is baseline egress; only a direct destination is added.
      ...endpoints
        .filter(({ name, url }) => allowed(name) && new URL(url).origin !== gateway.origin)
        .map(({ url }) => egressOf(new URL(url))),
    ]),
    isAllowed: allowed,
    discover: () =>
      discoverPeers({
        gateway,
        apiKey,
        config,
        allowed,
        self: input.self,
        env,
      }),
    endpointOf,
    async send(target, text, call) {
      if (!allowed(target.name)) throw new Error(`Peer '${target.name}' is not allowed.`);
      const endpoint = endpointOf(target);
      return await sendPeerMessage({
        url: endpoint.url,
        basePath: endpoint.url.pathname,
        headers: endpoint.headers,
        caller: call.caller,
        text,
        timeoutMs: config.requestTimeoutMs,
        ...(call.signal ? { signal: call.signal } : {}),
      });
    },
  };
}

/** True when a composed capability is the peers one. The only producer of `PeersCapability`. */
export function isPeersCapability(capability: Capability): capability is PeersCapability {
  return capability.id === "peers";
}

/** Normalize a peer's free text before it reaches the prompt or a log. */
function oneLine(text: string, limit = 300): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function warn(message: string): void {
  console.warn(message);
}

interface DiscoveryInput {
  readonly gateway: URL;
  readonly apiKey: string;
  readonly config: PeersConfig;
  readonly allowed: (peer: string) => boolean;
  readonly self: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Resolve the allowed peers at boot from the registry and every explicit endpoint, concurrently
 * and against one deadline.
 *
 * Nothing here prevents the listener from opening: a failed registry request, an unreachable or
 * invalid card, and a name that is both registered and configured all produce one warning and
 * leave the name out. Names are deterministic: the result is sorted, never request order.
 */
async function discoverPeers(input: DiscoveryInput): Promise<PeerTarget[]> {
  const { config, allowed } = input;
  const signal = AbortSignal.timeout(config.discoveryTimeoutMs);
  const endpoints = config.discovery.endpoints.filter(
    ({ name }) => allowed(name) && name !== input.self,
  );

  const [registry, explicit] = await Promise.all([
    config.discovery.litellm ? fetchRegistry(input, signal) : Promise.resolve([] as PeerTarget[]),
    Promise.all(endpoints.map((endpoint) => fetchEndpoint(input, endpoint, signal))),
  ]);

  const registered = new Map<string, PeerTarget>();
  for (const target of registry) {
    if (registered.has(target.name)) {
      warn(`Registry agent '${target.name}' appears more than once; only the first is used.`);
      continue;
    }
    registered.set(target.name, target);
  }
  const configured = new Map<string, PeerTarget>();
  for (const target of explicit.flatMap((entry) => (entry ? [entry] : []))) {
    if (configured.has(target.name)) {
      warn(`Endpoint '${target.name}' appears more than once; only the first is used.`);
      continue;
    }
    configured.set(target.name, target);
  }
  // A name reachable through two sources cannot be resolved unambiguously, so neither is offered.
  for (const name of configured.keys()) {
    if (!registered.has(name)) continue;
    registered.delete(name);
    configured.delete(name);
    warn(
      `Peer '${name}' is both registered in LiteLLM and configured as an endpoint; omitted because the name is ambiguous.`,
    );
  }
  return [...registered.values(), ...configured.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

/**
 * `GET /v1/agents` on the gateway. A non-admin key receives only the agents granted to it, so an
 * empty array is reported as a possible missing grant rather than as an empty colony.
 */
async function fetchRegistry(input: DiscoveryInput, signal: AbortSignal): Promise<PeerTarget[]> {
  const url = new URL("v1/agents", input.gateway);
  let response: Response;
  try {
    response = await peerRequest(
      url,
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${input.apiKey}`,
        },
        signal,
      },
      "GET",
    );
  } catch (error) {
    warn(
      `Peer discovery through the LiteLLM registry failed: ${error instanceof Error ? error.message : "could not be reached"}.`,
    );
    return [];
  }
  if (!response.ok) {
    warn(
      `Peer discovery through the LiteLLM registry answered with HTTP ${response.status}; continuing without registry peers.`,
    );
    return [];
  }
  const parsed = z.array(z.unknown()).safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) {
    warn("Peer discovery through the LiteLLM registry returned an invalid agent list.");
    return [];
  }
  if (parsed.data.length === 0) {
    warn(
      "Peer discovery through the LiteLLM registry returned no agents; check that the colonist key is granted the intended agents.",
    );
    return [];
  }

  const targets: PeerTarget[] = [];
  for (const raw of parsed.data) {
    const entry = registryAgentSchema.safeParse(raw);
    if (!entry.success) {
      warn("A LiteLLM registry agent entry is invalid; omitted.");
      continue;
    }
    const agent = entry.data;
    if (agent.enabled === false) continue;
    if (agent.agent_name === input.self || agent.agent_id === input.self) continue;
    if (!PEER_NAME.test(agent.agent_name) || !PEER_NAME.test(agent.agent_id)) {
      warn(
        `Registry agent '${oneLine(agent.agent_name)}' has a name or id that is not a path segment; omitted.`,
      );
      continue;
    }
    if (!input.allowed(agent.agent_name)) continue;
    if (!agent.agent_card_params) {
      warn(`Registry agent '${agent.agent_name}' has no agent card parameters; omitted.`);
      continue;
    }
    targets.push({
      name: agent.agent_name,
      description: oneLine(
        agent.agent_card_params.description ?? `The ${agent.agent_name} colonist.`,
      ),
      skills: agent.agent_card_params.skills.map(({ id }) => oneLine(id, 60)),
      destination: { kind: "gateway", agentId: agent.agent_id },
      auth: "litellm",
    });
  }
  return targets;
}

/**
 * Fetch one explicit endpoint's card with that endpoint's own auth. A failure is logged and the
 * peer omitted; the LiteLLM key never travels to an endpoint that did not ask for it.
 */
async function fetchEndpoint(
  input: DiscoveryInput,
  endpoint: PeerEndpointConfig,
  signal: AbortSignal,
): Promise<PeerTarget | undefined> {
  const url = new URL(endpoint.url);
  let response: Response;
  try {
    // `auth` is a union of validated values, so a bearer variable is known to be set.
    const auth =
      endpoint.auth === "none"
        ? {}
        : peerAuthHeaders({ auth: endpoint.auth, apiKey: input.apiKey, env: input.env });
    response = await peerRequest(
      peerCardUrl(url),
      { headers: { Accept: "application/json", "A2A-Version": "1.0", ...auth }, signal },
      "GET",
      url.pathname,
    );
  } catch (error) {
    warn(
      `Peer '${endpoint.name}' is absent: ${error instanceof Error ? error.message : "could not be reached"}.`,
    );
    return undefined;
  }
  if (!response.ok) {
    warn(`Peer '${endpoint.name}' is absent: answered with HTTP ${response.status}.`);
    return undefined;
  }
  const card = cardSchema.safeParse(await response.json().catch(() => undefined));
  if (!card.success) {
    warn(`Peer '${endpoint.name}' is absent: did not return an agent card.`);
    return undefined;
  }
  return {
    name: endpoint.name,
    description: oneLine(card.data.description ?? `The ${endpoint.name} colonist.`),
    skills: card.data.skills.map(({ id }) => oneLine(id, 60)),
    destination: { kind: "endpoint", url },
    auth: endpoint.auth,
  };
}
