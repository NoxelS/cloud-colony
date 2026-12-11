import { Role } from "@a2a-js/sdk";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type {
  ConversationId,
  ToolExecutionApi,
  ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAgentCard } from "../../src/runtime/a2a/card.js";
import { createTextMessageHandler } from "../../src/runtime/a2a/executor.js";
import { startA2aServer } from "../../src/runtime/a2a/server.js";
import { createMessageReply } from "../../src/runtime/bootstrap.js";
import { compose } from "../../src/runtime/capabilities/compose.js";
import {
  isPeersCapability,
  type PeersCapability,
  type PeerTarget,
} from "../../src/runtime/capabilities/peers/directory.js";
import { createSpeakToColonistTool } from "../../src/runtime/capabilities/peers/tool.js";
import { parseConfig } from "../../src/runtime/config/load.js";
import { buildColonyPrompt } from "../../src/runtime/llm/prompt.js";

const base = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: colonist-a
  description: Asks peers.
model:
  provider: litellm
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
server:
  port: 8080
`;
// `LITELLM_BASE_URL` carries `/v1`; peer routing lives at its origin.
const litellmBaseUrl = "http://gateway.test:4000/v1";
const apiKey = "peer-test-key";
const env = { LITELLM_BASE_URL: litellmBaseUrl, LITELLM_API_KEY: apiKey };

interface GatewayCall {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly signal: AbortSignal | null | undefined;
}

let calls: GatewayCall[];
let route: (call: GatewayCall) => Response | Promise<Response>;
// A stubbed fetch must not swallow the test's own requests to its loopback listener.
const realFetch = globalThis.fetch;

function stubNetwork(handler: (call: GatewayCall) => Response | Promise<Response>): void {
  route = handler;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "127.0.0.1") return await realFetch(input, init);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const call = {
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body,
        signal: init?.signal,
      };
      calls.push(call);
      return await route(call);
    }),
  );
}

function registry(agents: readonly unknown[]): Response {
  return Response.json(agents);
}

function agent(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent_id: name,
    agent_name: name,
    enabled: true,
    agent_card_params: {
      description: `The ${name} colonist.`,
      skills: [{ id: name, name }],
    },
    ...extra,
  };
}

function card(name: string): Response {
  return Response.json({
    name,
    description: `The ${name} colonist.`,
    skills: [{ id: name, name }],
  });
}

function reply(text: string): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: 1,
    result: {
      message: {
        messageId: "peer-1",
        contextId: "c",
        role: "ROLE_AGENT",
        parts: [{ text }],
      },
    },
  });
}

function taskReplyWithArtifact(statusText: string, artifactText: string): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: 1,
    result: {
      task: {
        id: "task-1",
        contextId: "c",
        status: {
          state: "TASK_STATE_COMPLETED",
          message: { parts: [{ text: statusText }] },
        },
        artifacts: [{ artifactId: "a", name: "result", parts: [{ text: artifactText }] }],
      },
    },
  });
}

function configSource(peers: string): string {
  return `${base}capabilities:\n  peers:\n${peers}`;
}

function composePeers(peers: string, environment: NodeJS.ProcessEnv = env): PeersCapability {
  const source = configSource(peers);
  const config = parseConfig("colonist.yaml", source, environment);
  const composition = compose(config.capabilities, { env: environment, config });
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  if (!capability || !isPeersCapability(capability)) throw new Error("peers did not compose.");
  return capability;
}

function toolApi(peerOrigin: string | null): ToolExecutionApi {
  return {
    conversationId: 1 as ConversationId,
    snapshot: async () => ({ peerOrigin }),
  } as unknown as ToolExecutionApi;
}

function outputText(result: ToolExecutionResult): string {
  return (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

const gatewayTarget: PeerTarget = {
  name: "researcher",
  description: "Research specialist.",
  skills: ["web-search"],
  destination: { kind: "gateway", agentId: "researcher" },
  auth: "litellm",
};

const directTarget: PeerTarget = {
  name: "metrics",
  description: "Metrics.",
  skills: [],
  destination: { kind: "endpoint", url: new URL("http://metrics.test:8080/") },
  auth: "none",
};

beforeEach(() => {
  calls = [];
  stubNetwork(() => new Response("unexpected request", { status: 500 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("parses the wildcard allow list and the discovery defaults", () => {
  const config = parseConfig(
    "colonist.yaml",
    configSource(`    allow: "*"\n    discovery:\n      litellm: false\n`),
  );
  expect(config.capabilities?.peers).toMatchObject({
    allow: "*",
    discovery: { litellm: false, endpoints: [] },
    discoveryTimeoutMs: 5_000,
    requestTimeoutMs: 600_000,
  });
});

it("rejects duplicate endpoint names at parse time", () => {
  expect(() =>
    parseConfig(
      "colonist.yaml",
      configSource(`    allow: "*"
    discovery:
      endpoints:
        - name: one
          url: http://one.test/
        - name: one
          url: http://other.test/
`),
    ),
  ).toThrow(/discovery\.endpoints: must not name the same endpoint twice/u);
});

it("rejects an endpoint URL with a query", () => {
  expect(() =>
    parseConfig(
      "colonist.yaml",
      configSource(`    allow: "*"
    discovery:
      endpoints:
        - name: one
          url: http://one.test/?key=value
`),
    ),
  ).toThrow(/must be an HTTP or HTTPS URL without credentials, a query, or a fragment/u);
});

it("rejects litellm auth on a non-gateway origin at composition time", () => {
  const source = configSource(`    allow: "*"
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
          auth: litellm
`);
  const config = parseConfig("colonist.yaml", source);
  expect(() => compose(config.capabilities, { env, config })).toThrow(
    /'litellm' is only valid when the endpoint origin is the gateway origin \(http:\/\/gateway\.test:4000\), not http:\/\/metrics\.test:8080/u,
  );
});

it("fails composition when a named bearer variable is unset", () => {
  const source = configSource(`    allow: "*"
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
          auth:
            bearerEnv: METRICS_TOKEN
`);
  const config = parseConfig("colonist.yaml", source);
  expect(() => compose(config.capabilities, { env, config })).toThrow(
    /auth\.bearerEnv: METRICS_TOKEN is not set in the process environment/u,
  );
});

it("adds gateway override and direct endpoint egress, once per destination", () => {
  const peers = composePeers(`    allow: [metrics]
    gatewayBaseUrl: http://gateway.test:4000/
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
        - name: skipped
          url: http://skipped.test:8080/
`);
  expect(peers.egress).toEqual([
    { host: "gateway.test", port: 4000 },
    { host: "metrics.test", port: 8080 },
  ]);
});

it("discovers registry agents and skips disabled, invalid, self, and unallowed peers", async () => {
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => warnings.push(line));
  stubNetwork(() =>
    registry([
      agent("researcher"),
      agent("disabled", { enabled: false }),
      agent("Bad_Name"),
      agent("colonist-a"),
      agent("unlisted"),
    ]),
  );
  const peers = composePeers(`    allow: [researcher, disabled, colonist-a]
`);
  const directory = await peers.discover();
  expect(directory).toEqual([
    {
      name: "researcher",
      description: "The researcher colonist.",
      skills: ["researcher"],
      destination: { kind: "gateway", agentId: "researcher" },
      auth: "litellm",
    },
  ]);
  // The registry response is the whole request: no card is fetched a second time.
  expect(calls.map(({ url }) => `${url.host}${url.pathname}`)).toEqual([
    "gateway.test:4000/v1/agents",
  ]);
  expect(warnings.some((line) => line.includes("not a path segment"))).toBe(true);
});

it("skips one invalid registry entry and keeps the valid ones", async () => {
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => warnings.push(line));
  stubNetwork(() => registry([agent("researcher"), { agent_name: 42 }]));
  const peers = composePeers(`    allow: "*"\n`);
  expect((await peers.discover()).map(({ name }) => name)).toEqual(["researcher"]);
  expect(warnings).toEqual(["A LiteLLM registry agent entry is invalid; omitted."]);
});

it("uses agent_name for the model and agent_id for the gateway path", async () => {
  stubNetwork(() => registry([agent("researcher", { agent_id: "agent-id-1" })]));
  const peers = composePeers(`    allow: [researcher]\n`);
  const [target] = await peers.discover();
  expect(target?.destination).toEqual({ kind: "gateway", agentId: "agent-id-1" });
  stubNetwork(() => reply("ok"));
  if (!target) throw new Error("registry peer missing");
  expect(await peers.send(target, "Hello", { caller: "colonist-a" })).toBe("ok");
  expect(calls.at(-1)?.url.pathname).toBe("/a2a/agent-id-1");
});

it("uses the LiteLLM key for an explicit endpoint at the gateway origin", async () => {
  stubNetwork(({ url }) =>
    url.pathname.endsWith("/agent-card.json") ? card("cloudflare-ops") : reply("ok"),
  );
  const peers = composePeers(`    allow: "*"
    discovery:
      litellm: false
      endpoints:
        - name: cloudflare-ops
          url: http://gateway.test:4000/a2a/cloudflare-ops
          auth: litellm
`);
  const [target] = await peers.discover();
  expect(target?.auth).toBe("litellm");
  expect(calls[0]?.url.pathname).toBe("/a2a/cloudflare-ops/.well-known/agent-card.json");
  expect(calls[0]?.headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
  if (!target) throw new Error("endpoint peer missing");
  expect(await peers.send(target, "Hello", { caller: "colonist-a" })).toBe("ok");
  expect(calls[1]?.url.pathname).toBe("/a2a/cloudflare-ops");
  expect(calls[1]?.headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
});

it("keeps boot alive when the registry answers 403", async () => {
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => warnings.push(line));
  stubNetwork(() => new Response("no", { status: 403 }));
  const peers = composePeers(`    allow: "*"\n`);
  expect(await peers.discover()).toEqual([]);
  expect(warnings).toEqual([
    "Peer discovery through the LiteLLM registry answered with HTTP 403; continuing without registry peers.",
  ]);
});

it("keeps boot alive when the registry is unreachable", async () => {
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => warnings.push(line));
  stubNetwork(({ url }) => {
    if (url.pathname === "/v1/agents") throw new Error("fetch failed");
    return new Response("unexpected", { status: 500 });
  });
  const peers = composePeers(`    allow: "*"\n`);
  expect(await peers.discover()).toEqual([]);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/registry failed: could not be reached/u);
});

it("fetches an explicit endpoint card with that endpoint's auth and never the LiteLLM key", async () => {
  stubNetwork(({ url }) => {
    if (url.hostname === "metrics.test") return card("metrics");
    if (url.hostname === "researcher.test") return card("researcher");
    return new Response("unexpected", { status: 500 });
  });
  const peers = composePeers(
    `    allow: "*"
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
        - name: researcher
          url: http://researcher.test:8080/a2a
          auth:
            bearerEnv: RESEARCHER_TOKEN
`,
    { ...env, RESEARCHER_TOKEN: "researcher-secret" },
  );
  const directory = await peers.discover();
  expect(directory.map(({ name }) => name)).toEqual(["metrics", "researcher"]);
  const cards = calls.map((call) => call);
  expect(
    cards.find(({ url }) => url.hostname === "metrics.test")?.headers.get("Authorization"),
  ).toBe(null);
  expect(
    cards.find(({ url }) => url.hostname === "researcher.test")?.headers.get("Authorization"),
  ).toBe("Bearer researcher-secret");
  expect(cards.some(({ headers }) => headers.get("Authorization") === `Bearer ${apiKey}`)).toBe(
    false,
  );
  // The card is one segment below the configured endpoint.
  expect(calls.find(({ url }) => url.hostname === "researcher.test")?.url.pathname).toBe(
    "/a2a/.well-known/agent-card.json",
  );
});

it("never contacts an explicit endpoint outside the allow list", async () => {
  const peers = composePeers(`    allow: [metrics]
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
        - name: skipped
          url: http://skipped.test:8080/
`);
  await peers.discover();
  expect(calls.map(({ url }) => url.hostname)).toEqual(["metrics.test"]);
});

it("omits a name that is both registered and configured as an endpoint", async () => {
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => warnings.push(line));
  stubNetwork(({ url }) =>
    url.hostname === "gateway.test" ? registry([agent("researcher")]) : card("researcher"),
  );
  const peers = composePeers(`    allow: "*"
    discovery:
      endpoints:
        - name: researcher
          url: http://researcher.test:8080/
`);
  expect(await peers.discover()).toEqual([]);
  expect(warnings.some((line) => line.includes("ambiguous"))).toBe(true);
});

it("sends one gateway message with the supplied text and the caller's identity", async () => {
  stubNetwork(() => reply("four"));
  const peers = composePeers(`    allow: "*"\n`);
  expect(await peers.send(gatewayTarget, "What is 2+2?", { caller: "colonist-a" })).toBe("four");
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.url.hostname).toBe("gateway.test");
  expect(call?.url.pathname).toBe("/a2a/researcher");
  expect(call?.headers.get("A2A-Version")).toBe("1.0");
  expect(call?.headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
  expect(call?.body).toMatchObject({
    jsonrpc: "2.0",
    method: "SendMessage",
    params: {
      metadata: { "cloud-colony/peer-origin": "colonist-a" },
      message: { role: "ROLE_USER", parts: [{ text: "What is 2+2?" }] },
    },
  });
});

it("sends one direct endpoint message to its configured URL", async () => {
  stubNetwork(() => reply("ok"));
  const peers = composePeers(`    allow: "*"
    discovery:
      litellm: false
      endpoints:
        - name: metrics
          url: http://metrics.test:8080/
`);
  expect(await peers.send(directTarget, "Hello", { caller: "colonist-a" })).toBe("ok");
  expect(calls.map(({ url }) => url.href)).toEqual(["http://metrics.test:8080/"]);
  expect(calls[0]?.headers.get("Authorization")).toBe(null);
});

it.each([
  {
    statusText: "From the task.",
    artifactText: "From the task.",
    expected: "From the task.",
  },
  {
    statusText: "Status details.",
    artifactText: "From an artifact.",
    expected: "Status details.\nFrom an artifact.",
  },
  {
    statusText: "From the task. ",
    artifactText: "From the task.",
    expected: "From the task.\nFrom the task.",
  },
])(
  "combines peer status and artifact text when status is $statusText",
  async ({ statusText, artifactText, expected }) => {
    stubNetwork(() => taskReplyWithArtifact(statusText, artifactText));
    const peers = composePeers(`    allow: "*"\n`);
    expect(await peers.send(gatewayTarget, "Hello", { caller: "colonist-a" })).toBe(expected);
  },
);

it("runs the model tool with a gateway target and logs the call", async () => {
  stubNetwork(() => reply("four"));
  const peers = composePeers(`    allow: "*"\n`);
  const lines: string[] = [];
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
    log: (line) => lines.push(line),
  });
  const result = await tool.execute(
    { peer: "researcher", message: "What is 2+2?" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(result.isError).toBeUndefined();
  expect(outputText(result)).toBe("four");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(
    /^speak_to_colonist caller=colonist-a target=researcher durationMs=\d+ outcome=ok$/u,
  );
});

it("refuses the immediate requester before any HTTP request", async () => {
  stubNetwork(() => reply("must not be reached"));
  const peers = composePeers(`    allow: "*"\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-b",
  });
  const result = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi("researcher"),
    BACKGROUND_CONTEXT,
  );
  expect(result.isError).toBe(true);
  expect(outputText(result)).toMatch(/asked this request; choose another peer or answer directly/u);
  expect(calls).toEqual([]);
});

it("can call a different peer when the requester is excluded", async () => {
  stubNetwork(() => reply("ok"));
  const peers = composePeers(`    allow: "*"\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget, directTarget],
    caller: "colonist-b",
  });
  const result = await tool.execute(
    { peer: "metrics", message: "Hello" },
    toolApi("researcher"),
    BACKGROUND_CONTEXT,
  );
  expect(result.isError).toBeUndefined();
  expect(calls).toHaveLength(1);
});

it("reports unknown and disallowed peers without a request", async () => {
  const peers = composePeers(`    allow: [researcher]\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
  });
  const unknown = await tool.execute(
    { peer: "nobody", message: "Hello" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(unknown.isError).toBe(true);
  expect(outputText(unknown)).toMatch(/unknown peer 'nobody'\. Available peers: researcher\./u);
  expect(calls).toEqual([]);
});

it("turns an authorization failure into a tool error without retrying", async () => {
  stubNetwork(() => new Response("denied", { status: 401 }));
  const peers = composePeers(`    allow: "*"\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
  });
  const result = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(result.isError).toBe(true);
  expect(outputText(result)).toMatch(/failed: the peer answered with HTTP 401/u);
  expect(calls).toHaveLength(1);
});

it("turns invalid and empty A2A replies into tool errors", async () => {
  stubNetwork(({ url }) =>
    url.pathname === "/a2a/researcher/.well-known/agent-card.json"
      ? card("researcher")
      : Response.json({ jsonrpc: "2.0", id: 1, result: { message: { parts: [] } } }),
  );
  const peers = composePeers(`    allow: "*"\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
  });
  const empty = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(empty.isError).toBe(true);
  expect(outputText(empty)).toMatch(/the peer returned no text/u);

  stubNetwork(({ url }) =>
    url.pathname.endsWith("/agent-card.json") ? card("researcher") : Response.json([]),
  );
  const invalid = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(invalid.isError).toBe(true);
  expect(outputText(invalid)).toMatch(/the peer returned an invalid A2A response/u);
});

it("times out one peer call at requestTimeoutMs", async () => {
  stubNetwork(
    ({ signal }) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })),
        );
      }),
  );
  const peers = composePeers(`    allow: "*"\n    requestTimeoutMs: 50\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
  });
  const result = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(result.isError).toBe(true);
  expect(outputText(result)).toMatch(/failed: timed out/u);
  expect(calls).toHaveLength(1);
});

it("reports an unreachable peer as one tool error", async () => {
  stubNetwork(() => {
    throw new Error("fetch failed");
  });
  const peers = composePeers(`    allow: "*"\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
  });
  const result = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi(null),
    BACKGROUND_CONTEXT,
  );
  expect(result.isError).toBe(true);
  expect(outputText(result)).toMatch(/failed: could not be reached/u);
  expect(calls).toHaveLength(1);
});

it("cancels an in-flight peer call when the tool context aborts", async () => {
  stubNetwork(({ signal }) => {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  });
  const peers = composePeers(`    allow: "*"\n`);
  const tool = createSpeakToColonistTool({
    peers,
    directory: [gatewayTarget],
    caller: "colonist-a",
  });
  const context = withAbortSignal(AbortSignal.abort(), BACKGROUND_CONTEXT);
  const result = await tool.execute(
    { peer: "researcher", message: "Hello" },
    toolApi(null),
    context,
  );
  expect(result.isError).toBe(true);
  expect(outputText(result)).toMatch(/failed: was cancelled/u);
  expect(calls[0]?.signal?.aborted).toBe(true);
});

it("builds the base prompt's peer directory only when a peer is available", () => {
  const input = {
    id: "colonist-a",
    description: "Asks peers.",
    capabilities: [{ id: "peers", description: "Ask another colonist." }],
    tools: ["speak_to_colonist"],
  };
  const withPeers = buildColonyPrompt({
    ...input,
    peers: [{ name: "researcher", description: "Research specialist.", skills: ["web-search"] }],
  });
  expect(withPeers).toContain("## Colony peers");
  expect(withPeers).toContain("- `researcher` - Research specialist. Skills: web-search.");
  const withoutPeers = buildColonyPrompt({ ...input, peers: [] });
  expect(withoutPeers).not.toContain("## Colony peers");
});

// Serve the colonist the way bootstrap does: the card from the composition, the handler from
// `createMessageReply`. No peer skills or extensions are contributed any more.
const serverSource = configSource(`    allow: "*"\n`);
const serverConfig = parseConfig("colonist.yaml", serverSource);

interface JsonRpcResponse {
  readonly result?: { readonly message?: { readonly parts?: { readonly text?: string }[] } };
  readonly error?: { readonly code: number; readonly message: string };
}

async function sendMessage(origin: string, params: unknown): Promise<JsonRpcResponse> {
  const response = await fetch(`${origin}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "A2A-Version": "1.0" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params }),
  });
  return (await response.json()) as JsonRpcResponse;
}

function textParams(
  text: string,
  metadata?: Record<string, unknown>,
  messageMetadata?: Record<string, unknown>,
): unknown {
  return {
    tenant: "",
    ...(metadata ? { metadata } : {}),
    message: {
      messageId: "caller-1",
      contextId: "",
      role: Role.ROLE_USER,
      parts: [{ text }],
      ...(messageMetadata ? { metadata: messageMetadata } : {}),
    },
  };
}

async function serve(
  replyFor: (text: string, options?: { readonly peerOrigin?: string }) => Promise<string>,
) {
  const composition = compose(serverConfig.capabilities, { env, config: serverConfig });
  const server = await startA2aServer(
    () => buildAgentCard({ config: serverConfig, composition }),
    (card) => createTextMessageHandler(card, createMessageReply({ generate: replyFor })),
    { port: 0, shutdownTimeoutMs: 35_000 },
  );
  return { server, origin: `http://127.0.0.1:${server.port}` };
}

it("rejects metadata.delegate with the migration error and never forwards", async () => {
  let generated = 0;
  const { server, origin } = await serve(async () => {
    generated += 1;
    return "local";
  });
  try {
    for (const params of [
      textParams("Hello", { delegate: "researcher" }),
      textParams("Hello", undefined, { delegate: "researcher" }),
    ]) {
      const response = await sendMessage(origin, params);
      expect(response.error?.code).toBe(-32602);
      expect(response.error?.message).toMatch(/metadata\.delegate was removed/u);
      expect(response.error?.message).toMatch(/speak_to_colonist/u);
    }
    expect(generated).toBe(0);
  } finally {
    await server.close();
  }
});

it("answers a normal message locally and passes the immediate requester through", async () => {
  const seen: (string | undefined)[] = [];
  const { server, origin } = await serve(async (_text, options) => {
    seen.push(options?.peerOrigin);
    return "local answer";
  });
  try {
    const local = await sendMessage(origin, textParams("Hello"));
    expect(local.result?.message?.parts?.[0]?.text).toBe("local answer");
    const fromPeer = await sendMessage(
      origin,
      textParams("Hello", { "cloud-colony/peer-origin": "colonist-b" }),
    );
    expect(fromPeer.result?.message?.parts?.[0]?.text).toBe("local answer");
    expect(seen).toEqual([undefined, "colonist-b"]);

    const malformed = await sendMessage(
      origin,
      textParams("Hello", { "cloud-colony/peer-origin": "Not A Name" }),
    );
    expect(malformed.error?.code).toBe(-32602);
    expect(malformed.error?.message).toMatch(/cloud-colony\/peer-origin must name a colonist/u);
  } finally {
    await server.close();
  }
});

it("advertises neither the delegate extension nor delegate skills", async () => {
  const { server, origin } = await serve(async () => "local");
  try {
    const card = (await (await fetch(`${origin}/.well-known/agent-card.json`)).json()) as {
      capabilities: { extensions: unknown[] };
      skills: { id: string }[];
    };
    expect(card.capabilities.extensions).toEqual([]);
    expect(card.skills.map(({ id }) => id)).toEqual(["colonist-a"]);
  } finally {
    await server.close();
  }
});
