import { Role } from "@a2a-js/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAgentCard } from "../../src/runtime/a2a/card.js";
import { createTextMessageHandler } from "../../src/runtime/a2a/executor.js";
import { startA2aServer } from "../../src/runtime/a2a/server.js";
import { createMessageReply, withPeerSkills } from "../../src/runtime/bootstrap.js";
import { type Composition, compose } from "../../src/runtime/capabilities/compose.js";
import type { PeersCapability } from "../../src/runtime/capabilities/peers/directory.js";
import { delegateText } from "../../src/runtime/capabilities/peers/directory.js";
import { parseConfig } from "../../src/runtime/config/load.js";

// A colonist that may delegate to `hello-world` through the LiteLLM gateway.
const base = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: delegating
  description: Delegates to a peer colonist.
model:
  provider: litellm
  id: qwen4-35b-a3b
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

interface GatewayCall {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly signal: AbortSignal | null | undefined;
}

let calls: GatewayCall[];

/**
 * Stand in for LiteLLM. Peer traffic may only leave through the gateway, so a request to any other
 * host is a missing assertion rather than a real connection.
 */
function stubGateway(handler: (call: GatewayCall) => Response | Promise<Response>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname !== "gateway.test") return await realFetch(input, init);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const call = {
        method: init?.method ?? "GET",
        path: url.pathname,
        headers: new Headers(init?.headers),
        body,
        signal: init?.signal,
      };
      calls.push(call);
      return await handler(call);
    }),
  );
}

function peerCard(name: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({
    name,
    description: `The ${name} colonist.`,
    skills: [{ id: name, name, description: `Runs ${name}.`, tags: [] }],
    supportedInterfaces: [{ url: `http://${name}/`, protocolBinding: "JSONRPC" }],
    ...extra,
  });
}

/** A protocol-faithful A2A reply: the payload is wrapped in `result.message` or `result.task`. */
function reply(kind: "message" | "task", text: string): Response {
  const result =
    kind === "message"
      ? {
          message: {
            messageId: "peer-1",
            contextId: "c",
            role: "ROLE_AGENT",
            parts: [{ text }],
          },
        }
      : {
          task: {
            id: "task-1",
            contextId: "c",
            status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ text }] } },
            artifacts: [],
          },
        };
  return Response.json({ jsonrpc: "2.0", id: 1, result });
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

/** A gateway that answers discovery and then the message. */
function stubPeer(options: {
  name: string;
  kind?: "message" | "task";
  text?: string;
  card?: () => Response;
}): void {
  stubGateway(({ path }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? (options.card?.() ?? peerCard(options.name))
      : reply(options.kind ?? "message", options.text ?? "Peer says hello."),
  );
}

function configSource(allow: readonly string[], gatewayBaseUrl?: string, extra = ""): string {
  return `${base}capabilities:\n  peers:\n    allow: [${allow.join(", ")}]\n${
    gatewayBaseUrl ? `    gatewayBaseUrl: ${gatewayBaseUrl}\n` : ""
  }${extra}`;
}

function composePeers(allow: readonly string[], gatewayBaseUrl?: string, extra = "") {
  const config = parseConfig("colonist.yaml", configSource(allow, gatewayBaseUrl, extra));
  const composition = compose(config.capabilities, { env, config });
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  return { config, composition, capability };
}

function peersOf(composition: Composition): PeersCapability {
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  if (!capability) throw new Error("The peers capability did not compose.");
  return capability as PeersCapability;
}

/**
 * Serve the colonist exactly as bootstrap does: the card through `withPeerSkills`, the handler
 * through `createMessageReply`. The test then drives it over its own A2A listener.
 */
async function serve(allow: readonly string[], gatewayBaseUrl?: string) {
  const { config, composition } = composePeers(allow, gatewayBaseUrl);
  const peers = peersOf(composition);
  const served = await withPeerSkills(composition, peers);
  const server = await startA2aServer(
    () => buildAgentCard({ config, composition: served }),
    (card) =>
      createTextMessageHandler(
        card,
        createMessageReply({ peers, generate: async () => "Hello world!" }),
      ),
    { port: 0, shutdownTimeoutMs: 35_000 },
  );
  return { server, origin: `http://127.0.0.1:${server.port}`, peers };
}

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

function textParams(text: string, metadata?: { delegate: unknown }): unknown {
  return {
    tenant: "",
    ...(metadata ? { metadata: { delegate: metadata.delegate } } : {}),
    message: {
      messageId: "caller-1",
      contextId: "",
      role: Role.ROLE_USER,
      parts: [{ text }],
    },
  };
}

const allow = ["one", "slow", "three"];
const messageCalls = (): GatewayCall[] => calls.filter(({ method }) => method === "POST");

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("delegates a request-level delegate to the peer and returns its wrapped reply", async () => {
  stubPeer({ name: "hello-world" });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, textParams("Hello", { delegate: "hello-world" }));

    expect(response.result?.message?.parts?.[0]?.text).toBe("Peer says hello.");
    // The colonist called the gateway exactly once for the message, inside the peer's path.
    const [call] = messageCalls();
    expect(messageCalls()).toHaveLength(1);
    expect(call?.path).toBe("/a2a/hello-world");
    expect(call?.headers.get("A2A-Version")).toBe("1.0");
    expect(call?.headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
    // The body is A2A JSON-RPC in the wire shape the SDK parses.
    expect(call?.body).toMatchObject({
      jsonrpc: "2.0",
      method: "SendMessage",
      params: { message: { role: "ROLE_USER", parts: [{ text: "Hello" }] } },
    });
  } finally {
    await server.close();
  }
});

it("reads a reply wrapped as a task", async () => {
  stubPeer({ name: "hello-world", kind: "task", text: "From a task." });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, textParams("Hello", { delegate: "hello-world" }));
    expect(response.result?.message?.parts?.[0]?.text).toBe("From a task.");
  } finally {
    await server.close();
  }
});

it("reads a task artifact when the status message carries no text", async () => {
  stubGateway(({ path }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? peerCard("hello-world")
      : Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            task: {
              id: "task-1",
              contextId: "c",
              status: { state: "TASK_STATE_COMPLETED" },
              artifacts: [
                { artifactId: "a", name: "reply", parts: [{ text: "From an artifact." }] },
              ],
            },
          },
        }),
  );
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, textParams("Hello", { delegate: "hello-world" }));
    expect(response.result?.message?.parts?.[0]?.text).toBe("From an artifact.");
  } finally {
    await server.close();
  }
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
    stubGateway(({ path }) =>
      path.endsWith("/.well-known/agent-card.json")
        ? peerCard("hello-world")
        : taskReplyWithArtifact(statusText, artifactText),
    );
    const { server, origin } = await serve(["hello-world"]);
    try {
      const response = await sendMessage(origin, textParams("Hello", { delegate: "hello-world" }));
      expect(response.result?.message?.parts?.[0]?.text).toBe(expected);
    } finally {
      await server.close();
    }
  },
);

it("accepts the delegate on message metadata too", async () => {
  stubPeer({ name: "hello-world" });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, {
      tenant: "",
      message: {
        messageId: "caller-1",
        contextId: "",
        role: Role.ROLE_USER,
        parts: [{ text: "Hello" }],
        metadata: { delegate: "hello-world" },
      },
    });
    expect(response.result?.message?.parts?.[0]?.text).toBe("Peer says hello.");
  } finally {
    await server.close();
  }
});

it("answers its own prompts when no peer is named", async () => {
  stubPeer({ name: "hello-world" });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, textParams("Hello"));
    expect(response.result?.message?.parts?.[0]?.text).toBe("Hello world!");
    expect(messageCalls()).toEqual([]);
  } finally {
    await server.close();
  }
});

it("refuses a peer outside the allow list before reaching the gateway", async () => {
  stubPeer({ name: "hello-world" });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, textParams("Hello", { delegate: "other" }));
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toMatch(/is not in capabilities\.peers\.allow/u);
    expect(messageCalls()).toEqual([]);
  } finally {
    await server.close();
  }
});

it("rejects a malformed delegate instead of answering locally", async () => {
  stubPeer({ name: "hello-world" });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const response = await sendMessage(origin, textParams("Hello", { delegate: 42 }));
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toMatch(/metadata\.delegate must name a peer/u);
  } finally {
    await server.close();
  }
});

it("keeps a peer name inside its own path", async () => {
  stubPeer({ name: "hello-world" });
  const { composition } = composePeers(["hello-world"]);
  const peers = peersOf(composition);
  await expect(peers.client.send("../admin", "Hello")).rejects.toThrow(
    /only lowercase letters, digits, and hyphens/u,
  );
  expect(calls).toEqual([]);
});

it("fails a delegated message at the configured request timeout", async () => {
  stubGateway(({ path, signal }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? peerCard("hanging")
      : // The peer never answers: only its own abort budget ends the wait.
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })),
          );
        }),
  );
  const { composition } = composePeers(["hanging"], undefined, "    requestTimeoutMs: 100\n");
  const peers = peersOf(composition);
  const startedAt = Date.now();
  await expect(delegateText(peers, "hanging", "Hello")).rejects.toThrow(
    /did not answer: timed out/u,
  );
  // The old hardcoded budget was 30 seconds; the config value is what ends the wait.
  expect(Date.now() - startedAt).toBeLessThan(5_000);
});

it("follows one same-origin redirect inside the peer path", async () => {
  stubGateway(({ path }) => {
    if (path.endsWith("/.well-known/agent-card.json")) return peerCard("hello-world");
    if (path === "/a2a/hello-world") {
      return new Response(null, { status: 307, headers: { location: "/a2a/hello-world/" } });
    }
    return reply("message", "After the redirect.");
  });
  const { composition } = composePeers(["hello-world"]);
  const peers = peersOf(composition);
  expect(await peers.client.send("hello-world", "Hello")).toBe("After the redirect.");
  expect(calls.map(({ path }) => path)).toEqual(["/a2a/hello-world", "/a2a/hello-world/"]);
});

it("refuses a redirect to another origin", async () => {
  stubGateway(({ path }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? peerCard("hello-world")
      : new Response(null, {
          status: 307,
          headers: { location: "http://elsewhere.test/a2a/hello-world" },
        }),
  );
  const { composition } = composePeers(["hello-world"]);
  const peers = peersOf(composition);
  await expect(peers.client.send("hello-world", "Hello")).rejects.toThrow(
    /redirected .* to another origin/u,
  );
});

it("refuses a redirect that rewrites the message to GET", async () => {
  stubGateway(({ path }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? peerCard("hello-world")
      : new Response(null, { status: 302, headers: { location: "/a2a/hello-world/" } }),
  );
  const { composition } = composePeers(["hello-world"]);
  const peers = peersOf(composition);
  await expect(peers.client.send("hello-world", "Hello")).rejects.toThrow(/would drop it/u);
});

it("discovers peers concurrently and keeps allow-list order", async () => {
  const started: string[] = [];
  let release!: () => void;
  const allStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  stubGateway(async ({ path }) => {
    const name = path.split("/")[2] ?? "";
    started.push(name);
    if (started.length === allow.length) release();
    // Every peer waits until every peer has been requested. Serial discovery would deadlock here.
    await allStarted;
    return name === "slow" ? new Response("no", { status: 500 }) : peerCard(name);
  });
  const { composition } = composePeers(allow);
  const peers = peersOf(composition);
  const discovered = await peers.discover();
  expect(discovered.map(({ name }) => name)).toEqual(["one", "three"]);
  // Every peer was requested, so no handler was left waiting on the barrier.
  expect([...started].sort()).toEqual([...allow].sort());
});

it("uses gatewayBaseUrl as the gateway origin when the config sets one", async () => {
  stubPeer({ name: "hello-world" });
  const { composition } = composePeers(["hello-world"], gatewayOrigin);
  const peers = peersOf(composition);
  expect(peers.gateway.origin).toBe(gatewayOrigin);
  await peers.discover();
  expect(calls[0]?.path).toBe("/a2a/hello-world/.well-known/agent-card.json");
});

it("excludes a peer whose card is not an agent card", async () => {
  stubGateway(({ path }) =>
    path.endsWith("/.well-known/agent-card.json")
      ? Response.json({ skills: {} })
      : reply("message", "unused"),
  );
  const { composition } = composePeers(["broken"]);
  const peers = peersOf(composition);
  expect(await peers.discover()).toEqual([]);
});

it("rejects duplicate peer names at parse time", () => {
  expect(() => parseConfig("colonist.yaml", configSource(["hello-world", "hello-world"]))).toThrow(
    /must not name the same peer twice/u,
  );
});

it("rejects a malformed peer name at parse time", () => {
  expect(() => parseConfig("colonist.yaml", configSource(["Bad_Name"]))).toThrow(
    /must contain only lowercase letters, digits, and hyphens/u,
  );
});

it("advertises the delegate extension and one skill per reachable peer", async () => {
  stubPeer({ name: "hello-world" });
  const { server, origin } = await serve(["hello-world"]);
  try {
    const card = (await (await fetch(`${origin}/.well-known/agent-card.json`)).json()) as {
      capabilities: { extensions: { uri: string; required: boolean }[] };
      skills: { id: string }[];
    };
    expect(card.capabilities.extensions).toEqual([
      expect.objectContaining({ uri: "cloud-colony/a2a-delegate/v1", required: false }),
    ]);
    expect(card.skills.map(({ id }) => id)).toEqual(["delegating", "delegate-hello-world"]);
  } finally {
    await server.close();
  }
});

it("touches no gateway and serves no extension without the capability", async () => {
  stubGateway(() => new Response("must not be fetched", { status: 500 }));
  const config = parseConfig("colonist.yaml", base);
  const composition = compose(config.capabilities, { env, config });
  const server = await startA2aServer(
    () => buildAgentCard({ config, composition }),
    (card) =>
      createTextMessageHandler(
        card,
        createMessageReply({ peers: undefined, generate: async () => "Hello world!" }),
      ),
    { port: 0, shutdownTimeoutMs: 35_000 },
  );
  try {
    const card = (await (
      await fetch(`http://127.0.0.1:${server.port}/.well-known/agent-card.json`)
    ).json()) as { capabilities: { extensions: unknown[] }; skills: { id: string }[] };
    expect(card.capabilities.extensions).toEqual([]);
    expect(card.skills.map(({ id }) => id)).toEqual(["delegating"]);
    expect(calls).toEqual([]);
    // A delegate without the capability is an error, not a silent local answer.
    const response = await sendMessage(
      `http://127.0.0.1:${server.port}`,
      textParams("Hello", {
        delegate: "hello-world",
      }),
    );
    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toMatch(/does not enable/u);
  } finally {
    await server.close();
  }
});
