import type { AgentCard } from "@a2a-js/sdk";
import { Role } from "@a2a-js/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAgentCard } from "../../src/runtime/a2a/card.js";
import { createTextMessageHandler } from "../../src/runtime/a2a/executor.js";
import { startA2aServer } from "../../src/runtime/a2a/server.js";
import { compose } from "../../src/runtime/capabilities/compose.js";
import {
  delegateSkills,
  delegateText,
  isPeersCapability,
} from "../../src/runtime/capabilities/peers/directory.js";
import { parseConfig } from "../../src/runtime/config/load.js";

// A colonist that may delegate to `hello-world`, and the LiteLLM origin it would reach.
const base = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: delegating
  description: Delegates to a peer colonist.
model:
  provider: litellm
  name: Qwen 3.8 27B
server:
  port: 8080
`;
// `LITELLM_BASE_URL` carries `/v1`; peer routing lives at its origin.
const litellmBaseUrl = "http://gateway.test:4000/v1";
const gatewayOrigin = "http://gateway.test:4000";
const apiKey = "peer-test-key";
const env = { LITELLM_BASE_URL: litellmBaseUrl, LITELLM_API_KEY: apiKey };

const realFetch = globalThis.fetch;

/** Every request the fake gateway saw, as `METHOD path`. */
let requests: string[];

/**
 * Stand in for LiteLLM. Peer traffic may only leave through the gateway, so anything else in a test
 * is a missing assertion rather than a real connection.
 */
function stubGateway(handler: (request: { path: string; headers: Headers }) => Response): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      // Only the gateway host is faked; a loopback listener stays reachable.
      if (url.hostname !== "gateway.test") return await realFetch(input, init);
      requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return handler({ path: url.pathname, headers: new Headers(init?.headers) });
    }),
  );
}

function peerCard(name: string): Response {
  return Response.json({
    name,
    description: `The ${name} colonist.`,
    skills: [{ id: name, name, description: `Runs ${name}.` }],
  });
}

/** A gateway that answers discovery for `name` and the message for `reply`. */
function stubPeer(name: string, reply: string): void {
  stubGateway(({ path }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? peerCard(name)
      : Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            messageId: "peer-1",
            contextId: "c",
            role: "ROLE_AGENT",
            parts: [{ text: reply }],
          },
        }),
  );
}

function composePeers(allow: readonly string[], gatewayBaseUrl?: string) {
  const config = parseConfig(
    "colonist.yaml",
    `${base}capabilities:\n  peers:\n    allow: [${allow.join(", ")}]\n${
      gatewayBaseUrl ? `    gatewayBaseUrl: ${gatewayBaseUrl}\n` : ""
    }`,
  );
  const composition = compose(config.capabilities, { env, config });
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  if (!capability || !isPeersCapability(capability)) {
    throw new Error("The peers capability did not compose.");
  }
  return { config, composition, peers: capability };
}

beforeEach(() => {
  requests = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("forwards an allowlisted peer through the gateway and returns its text", async () => {
  const seen: Headers[] = [];
  stubGateway(({ path, headers }) => {
    seen.push(headers);
    return path.endsWith("/.well-known/agent-card.json")
      ? peerCard("hello-world")
      : Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            messageId: "peer-1",
            contextId: "c",
            role: "ROLE_AGENT",
            parts: [{ text: "Peer says hello." }],
          },
        });
  });
  // No `gatewayBaseUrl`: the gateway is derived from `LITELLM_BASE_URL`, `/v1` and all.
  const { config, composition, peers } = composePeers(["hello-world"]);
  const discovered = await peers.discover();
  const card = buildAgentCard({
    config,
    composition: {
      ...composition,
      cardContributions: [
        ...composition.cardContributions,
        { id: "peers", skills: delegateSkills(discovered) },
      ],
    },
  });
  // Discovery and the message both leave through the gateway, and `/v1` is not part of either path.
  expect(requests).toEqual(["GET /a2a/hello-world/.well-known/agent-card.json"]);
  expect(card.skills.map(({ id }) => id)).toEqual(["delegating", "delegate-hello-world"]);
  expect(await delegateText(peers, "hello-world", "Hello")).toBe("Peer says hello.");
  expect(requests.at(-1)).toBe("POST /a2a/hello-world");
  // A peer colonist rejects a version-less request, and LiteLLM authorizes on the key.
  expect(seen.at(-1)?.get("A2A-Version")).toBe("1.0");
  expect(seen.at(-1)?.get("Authorization")).toBe(`Bearer ${apiKey}`);
});

it("refuses a peer the config does not allow, without reaching the gateway", async () => {
  stubPeer("hello-world", "Peer says hello.");
  const { peers } = composePeers(["hello-world"]);
  await expect(delegateText(peers, "other-colonist", "Hello")).rejects.toThrow(
    /Peer 'other-colonist' is not in capabilities\.peers\.allow/u,
  );
  expect(requests).toEqual([]);
});

it("reports an unreachable peer once and does not retry", async () => {
  stubGateway(() => new Response("boom", { status: 500 }));
  const { config, composition, peers } = composePeers(["hello-world"]);
  // Discovery excludes the peer; the process stays healthy and the card loses no skill.
  expect(await peers.discover()).toEqual([]);
  expect(buildAgentCard({ config, composition }).skills.map(({ id }) => id)).toEqual([
    "delegating",
  ]);

  const attempts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      attempts.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return new Response("nope", { status: 502 });
    }),
  );
  await expect(delegateText(peers, "hello-world", "Hello")).rejects.toThrow(
    /Peer 'hello-world' did not answer: The gateway answered peer 'hello-world' with HTTP 502/u,
  );
  expect(attempts).toHaveLength(1);
});

it("routes to the origin when LITELLM_BASE_URL carries /v1", async () => {
  stubPeer("hello-world", "Peer says hello.");
  // The `/v1` suffix belongs to the model API; peer routing lives at the origin.
  const { peers } = composePeers(["hello-world"]);
  await peers.discover();
  await peers.client.send("hello-world", "Hello");
  expect(requests).toEqual([
    "GET /a2a/hello-world/.well-known/agent-card.json",
    "POST /a2a/hello-world",
  ]);
});

it("uses gatewayBaseUrl as the origin when the config sets one", async () => {
  stubPeer("hello-world", "Peer says hello.");
  const { peers } = composePeers(["hello-world"], gatewayOrigin);
  expect(peers.gateway.origin).toBe(gatewayOrigin);
  await peers.discover();
  expect(requests).toEqual(["GET /a2a/hello-world/.well-known/agent-card.json"]);
});

it("answers its own prompts when a peer is configured but none is named", async () => {
  // Enabling peers must not turn the colonist into a delegate-only agent: a message without
  // `metadata.delegate` still reaches the model, and no gateway request is made for it.
  stubPeer("hello-world", "Peer says hello.");
  const config = parseConfig(
    "colonist.yaml",
    `${base}capabilities:\n  peers:\n    allow: [hello-world]\n`,
  );
  const composition = compose(config.capabilities, { env, config });
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  if (!capability || !isPeersCapability(capability)) throw new Error("Peers did not compose.");
  // The executor types the card as served, so the interfaces the server adds are stubbed here.
  const handler = createTextMessageHandler(
    buildAgentCard({ config, composition }) as AgentCard,
    async (text, message) => {
      const delegate = message.metadata?.delegate;
      if (typeof delegate === "string") return await delegateText(capability, delegate, text);
      return "Hello world!";
    },
  );
  const reply = await handler.sendMessage(
    {
      tenant: "",
      message: {
        messageId: "own-1",
        contextId: "",
        taskId: "",
        role: Role.ROLE_USER,
        parts: [
          {
            content: { $case: "text", value: "Hello" },
            mediaType: "text/plain",
            filename: "",
            metadata: undefined,
          },
        ],
        extensions: [],
        referenceTaskIds: [],
        metadata: undefined,
      },
      configuration: undefined,
      metadata: undefined,
    },
    {} as never,
  );
  expect("messageId" in reply ? reply.parts : []).toHaveLength(1);
  expect(requests).toEqual([]);
});

it("rejects a malformed peer name at parse time", () => {
  expect(() =>
    parseConfig("colonist.yaml", `${base}capabilities:\n  peers:\n    allow: [Bad_Name]\n`),
  ).toThrow(/must contain only lowercase letters, digits, and hyphens/u);
});

it("serves no delegate extension and touches no gateway without the capability", async () => {
  // A config without `capabilities.peers` must behave exactly as before.
  const config = parseConfig("colonist.yaml", base);
  const composition = compose(config.capabilities, { env, config });
  stubGateway(() => new Response("must not be fetched", { status: 500 }));
  const server = await startA2aServer(
    () => buildAgentCard({ config, composition }),
    (card) =>
      createTextMessageHandler(card, async () => {
        throw new Error("The no-peers test never sends a message.");
      }),
    { port: 0 },
  );
  try {
    const card = (await (
      await fetch(`http://127.0.0.1:${server.port}/.well-known/agent-card.json`)
    ).json()) as { capabilities: { extensions: unknown[] }; skills: { id: string }[] };
    expect(card.capabilities.extensions).toEqual([]);
    expect(card.skills.map(({ id }) => id)).toEqual(["delegating"]);
    // No peer was configured, so nothing may leave for a gateway.
    expect(requests).toEqual([]);
  } finally {
    await server.close();
  }
});
