import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { mcpCredentials, type Selection } from "./index.js";

class DiscoveryError extends Error {}

function failure(error: unknown) {
  if (error instanceof StreamableHTTPError) return `gateway HTTP ${error.code}`;
  if (error instanceof Error && /timeout|timed out/iu.test(error.message)) return "timed out";
  return "gateway request failed";
}

function register(client: Client, tool: Tool, server: string): ToolRegistration {
  const suffix = createHash("sha256").update(tool.name).digest("hex").slice(0, 16);
  const label = tool.name.replace(/[^a-zA-Z0-9_]/gu, "_").slice(0, 43);
  return {
    name: `mcp_${label}_${suffix}`,
    description: `[${server}] ${tool.description || tool.name}`,
    parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
    replay: "unsafe",
    async execute(args, _api, context) {
      const signal = context.abortSignal;
      try {
        const result = CallToolResultSchema.parse(
          await client.callTool(
            { name: tool.name, arguments: z.record(z.string(), z.unknown()).parse(args) },
            undefined,
            { timeout: 30000, ...(signal && { signal }) },
          ),
        );
        const output = result.content.map((item) => ({
          type: "text" as const,
          text: item.type === "text" ? item.text : JSON.stringify(item),
        }));
        if (result.structuredContent)
          output.push({ type: "text", text: JSON.stringify(result.structuredContent) });
        return { output, isError: result.isError === true };
      } catch (error) {
        return {
          output: [
            {
              type: "text",
              text: `MCP ${tool.name} failed: ${signal?.aborted ? "cancelled" : failure(error)}`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}

export async function connectMcp(
  allow: Selection,
  baseUrl: string,
  apiKey: string,
  env: NodeJS.ProcessEnv,
) {
  const headers: Record<string, string> = { authorization: `Bearer ${apiKey}` };
  if (allow !== "*") {
    if (!allow.length) throw new Error("Cannot connect without a selected MCP server.");
    headers["x-mcp-servers"] = allow.join(",");
  }
  for (const credential of mcpCredentials(allow, env)) {
    const key = credential.env_vars[0];
    if (key) headers[credential.header_name] = `Bearer ${env[key]}`;
  }
  const client = new Client({ name: "cloud-colony", version: "1" });
  const signal = AbortSignal.timeout(15000);
  let discovering = true;
  const transport = new StreamableHTTPClientTransport(new URL("/mcp/", baseUrl), {
    requestInit: { headers },
    fetch: (url, init) => {
      // GET is the long-lived event stream. Bound POST even for notifications
      // where the SDK has no pending JSON-RPC response timer.
      const options = { ...init, redirect: "error" as const };
      if (init?.method === "GET") return fetch(url, options);
      const deadline =
        init?.method === "DELETE"
          ? AbortSignal.timeout(2000)
          : discovering
            ? signal
            : AbortSignal.timeout(32000);
      return fetch(url, {
        ...options,
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      });
    },
  });
  async function close() {
    try {
      if (transport.sessionId) await transport.terminateSession();
    } finally {
      await client.close();
    }
  }
  const tools: ToolRegistration[] = [];
  const seen = new Set<string>();
  const servers = new Set<string>();
  try {
    await client.connect(transport, { signal });
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { signal });
      for (const tool of page.tools) {
        const server = /^([a-z0-9][a-z0-9_]*)-.+$/u.exec(tool.name)?.[1];
        if (!server) throw new DiscoveryError("Expected alias-prefixed LiteLLM tools.");
        if (allow !== "*" && !allow.includes(server)) continue;
        servers.add(server);
        const registration = register(client, tool, server);
        if (seen.has(registration.name)) throw new DiscoveryError("Duplicate MCP tool name.");
        seen.add(registration.name);
        tools.push(registration);
      }
      cursor = page.nextCursor;
    } while (cursor);
    if (allow !== "*") {
      const missing = allow.filter((name) => !servers.has(name));
      if (missing.length)
        throw new DiscoveryError(
          `Unknown, inaccessible or empty MCP servers: ${missing.join(", ")}`,
        );
    }
    discovering = false;
    return { tools, close };
  } catch (error) {
    await close().catch(() => {});
    const reason = error instanceof DiscoveryError ? error.message : failure(error);
    throw new Error(
      `LiteLLM MCP discovery for ${allow.toString()} failed: ${signal.aborted ? "timed out" : reason}`,
    );
  }
}
