import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { afterEach, expect, it, vi } from "vitest";
import { connectMcp } from "../../src/runtime/capabilities/mcp/client.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function gateway(names: string[], call: (name: string) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === "tools/call") return call(params.name);
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            serverInfo: { name: "gateway", version: "1" },
            capabilities: { tools: {} },
          }
        : { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
}
const discover = () => connectMcp(["alpha"], "http://fixture.test/v1", "test", {});
// The adapter never uses the Pi document API.
const api = {} as ToolExecutionApi;
it("filters unexpected servers and routes colliding labels to their original tools", async () => {
  const call = vi.fn(() => new Response("private response", { status: 403 }));
  gateway(["alpha-read.item", "alpha-read_item", "excluded-read"], call);
  const session = await discover();
  try {
    expect(session.tools).toHaveLength(2);
    expect(new Set(session.tools.map((t) => t.name)).size).toBe(2);
    for (const tool of session.tools) {
      expect(await tool.execute({ name: "excluded-read" }, api, BACKGROUND_CONTEXT)).toMatchObject({
        isError: true,
        output: [{ text: expect.stringMatching(/HTTP 403$/u) }],
      });
    }
    expect(call.mock.calls).toEqual([["alpha-read.item"], ["alpha-read_item"]]);
  } finally {
    await session.close();
  }
});

it("fails closed if the selected alias is missing", async () => {
  gateway(["other-read"], () => Response.error());
  await expect(discover()).rejects.toThrow(/inaccessible.*alpha/u);
});

it("does not reflect gateway error bodies on discovery denial", async () => {
  vi.stubGlobal("fetch", async () => new Response("secret", { status: 403 }));
  await expect(discover()).rejects.toThrow(/alpha failed: gateway HTTP 403$/u);
});

it.each(["cancelled", "timed out"])("reports a pending call as %s", async (reason) => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  gateway(["alpha-read"], () => {
    started.resolve();
    return pending.promise;
  });
  const session = await discover();
  try {
    vi.useFakeTimers();
    const controller = new AbortController();
    const tool = session.tools[0];
    if (!tool) throw new Error("Missing alpha-read");
    const result = tool.execute({}, api, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
    await started.promise;
    if (reason === "cancelled") controller.abort();
    else await vi.advanceTimersByTimeAsync(30001);
    expect(await result).toMatchObject({
      isError: true,
      output: [{ text: expect.stringContaining(reason) }],
    });
  } finally {
    pending.resolve(new Response(null, { status: 202 }));
    await session.close();
  }
});

it("bounds discovery when the gateway stops responding", async () => {
  const deadline = new AbortController();
  const started = Promise.withResolvers<void>();
  const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  vi.stubGlobal(
    "fetch",
    (_url: URL, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        started.resolve();
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  try {
    const result = discover();
    await started.promise;
    deadline.abort();
    await expect(result).rejects.toThrow(/timed out/u);
  } finally {
    clock.mockRestore();
  }
});
