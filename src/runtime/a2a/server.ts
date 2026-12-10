import { once } from "node:events";
import { createServer } from "node:http";
import type { AgentCard } from "@a2a-js/sdk";
import type { A2ARequestHandler } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, UserBuilder } from "@a2a-js/sdk/server/express";
import express from "express";
import { registerProbes } from "../health/probes.js";

type CardMetadata = Omit<AgentCard, "supportedInterfaces">;

export interface A2aServerOptions {
  readonly port: number;
  readonly baseUrl?: string;
  /** How long a shutdown waits for in-flight requests before closing their connections. */
  readonly shutdownTimeoutMs: number;
}

export interface A2aServerHandle {
  /** The bound port, for callers that passed 0 and need to reach the listener. */
  readonly port: number;
  /** Stop the listener and wait for it to close, resolving on the server's close event. */
  readonly close: () => Promise<void>;
}

export async function startA2aServer(
  createCard: () => CardMetadata,
  createRequestHandler: (card: AgentCard) => A2ARequestHandler,
  options: A2aServerOptions,
): Promise<A2aServerHandle> {
  let baseUrl: URL | undefined;
  if (options.baseUrl) {
    baseUrl = URL.parse(options.baseUrl) ?? undefined;
    if (
      !baseUrl ||
      !["http:", "https:"].includes(baseUrl.protocol) ||
      baseUrl.username ||
      baseUrl.password ||
      baseUrl.pathname !== "/" ||
      baseUrl.search ||
      baseUrl.hash
    ) {
      throw new Error("server.baseUrl must be an HTTP or HTTPS origin.");
    }
  }

  // Build the card before listening: a throwing factory must reject startup without leaving a
  // bound socket behind. The composition already happened, so nothing here can fail after the
  // listener is up.
  const metadata = createCard();

  const app = express();
  app.disable("x-powered-by");
  const server = createServer(app);
  server.listen(options.port, "0.0.0.0");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");

  const card: AgentCard = {
    ...metadata,
    supportedInterfaces: [
      {
        url: baseUrl?.href ?? `http://127.0.0.1:${address.port}/`,
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
        tenant: "",
      },
    ],
  };
  const requestHandler = createRequestHandler(card);
  const discovery = agentCardHandler({ agentCardProvider: requestHandler });
  const rpc = jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication });
  registerProbes(app);
  app.use("/.well-known/agent-card.json", discovery);
  app.post("/", rpc);

  function shutdown() {
    const deadline = setTimeout(() => server.closeAllConnections(), options.shutdownTimeoutMs);
    deadline.unref();
    server.close(() => clearTimeout(deadline));
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.once("close", () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
  });

  console.log(`A2A listening on port ${address.port}`);
  return {
    port: address.port,
    close: () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      server.close((error) => (error ? reject(error) : resolve()));
      return promise;
    },
  };
}
