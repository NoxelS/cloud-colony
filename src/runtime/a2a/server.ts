import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AgentCard } from "@a2a-js/sdk";
import { type A2ARequestHandler, defaultServerCallContextBuilder } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, UserBuilder } from "@a2a-js/sdk/server/express";
import express from "express";
import { registerProbes } from "../health/probes.js";

type CardMetadata = Omit<AgentCard, "supportedInterfaces">;

export const STREAM_SIGNAL_KEY = "cloud-colony.streamSignal";
const streamSignals = new WeakMap<IncomingHttpHeaders, AbortSignal>();

export interface A2aServerOptions {
  readonly port: number;
  readonly baseUrl?: string;
  /** How long a shutdown waits for in-flight requests before closing their connections. */
  readonly shutdownTimeoutMs: number;
  /** Release resources the listener owns (the session database); runs once on close or failed start. */
  readonly cleanup?: () => Promise<void> | void;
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
  // Cleanup owns the session database on every exit path: explicit close, signal drain and a
  // startup failure. It runs once and never masks the failure that triggered it.
  let cleaned: Promise<void> | undefined;
  const cleanup = (): Promise<void> =>
    (cleaned ??= Promise.resolve()
      .then(() => options.cleanup?.())
      .then(() => undefined)
      .catch((error: unknown) => {
        console.error(
          `A2A cleanup failed: ${error instanceof Error ? error.message : "unexpected error"}`,
        );
      }));

  let server: Server | undefined;
  try {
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
    const listener = createServer(app);
    server = listener;
    listener.listen(options.port, "0.0.0.0");
    await once(listener, "listening");
    const address = listener.address();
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
    const rpc = jsonRpcHandler({
      requestHandler,
      userBuilder: UserBuilder.noAuthentication,
      contextBuilder: (options) => {
        const context = defaultServerCallContextBuilder(options);
        const signal = streamSignals.get(options.headers as IncomingHttpHeaders);
        if (signal) context.state.set(STREAM_SIGNAL_KEY, signal);
        return context;
      },
    });
    registerProbes(app);
    app.use("/.well-known/agent-card.json", discovery);
    app.post(
      "/",
      (req, res, next) => {
        const controller = new AbortController();
        streamSignals.set(req.headers, controller.signal);
        res.once("close", () => {
          if (!res.writableFinished) controller.abort();
        });
        next();
      },
      rpc,
    );

    function shutdown() {
      const deadline = setTimeout(() => listener.closeAllConnections(), options.shutdownTimeoutMs);
      deadline.unref();
      listener.close(() => {
        clearTimeout(deadline);
        // Cleanup may await I/O; hold the event loop until it settles, bounded by the drain budget.
        const hold = setTimeout(() => {}, options.shutdownTimeoutMs);
        void cleanup().finally(() => clearTimeout(hold));
      });
    }
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    listener.once("close", () => {
      process.off("SIGTERM", shutdown);
      process.off("SIGINT", shutdown);
    });

    console.log(`A2A listening on port ${address.port}`);
    return {
      port: address.port,
      close: async () => {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        try {
          listener.close((error) => (error ? reject(error) : resolve()));
          await promise;
        } finally {
          await cleanup();
        }
      },
    };
  } catch (error) {
    if (server?.listening) server.close();
    await cleanup();
    throw error;
  }
}
