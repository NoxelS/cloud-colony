import { RequestMalformedError } from "@a2a-js/sdk/errors";
import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { buildAgentCard } from "./a2a/card.js";
import { createTextMessageHandler, type TextRequest } from "./a2a/executor.js";
import { startA2aServer } from "./a2a/server.js";
import { type Composition, compose } from "./capabilities/compose.js";
import { capabilityManifest } from "./capabilities/contract.js";
import {
  assertAllowedPeer,
  delegateFrom,
  delegateSkills,
  delegateText,
  isPeersCapability,
  type PeersCapability,
} from "./capabilities/peers/directory.js";
import { isToolsCapability } from "./capabilities/tools/index.js";
import { configSourceLabel, loadConfigSource, resolveConfigSource } from "./config/load.js";
import { readLiteLlmConfig } from "./litellm-config.js";
import {
  createSessionGenerator,
  createTextGenerator,
  type GenerateTextOptions,
  ModelRequestError,
  type SessionGenerator,
} from "./llm/client.js";
import { createLiteLlmModel } from "./llm/model.js";
import { resolveModelSettings } from "./llm/model-settings.js";
import { buildColonyPrompt } from "./llm/prompt.js";
import { createPromptSource, PromptStore } from "./llm/prompt-source.js";
import { createSessionService } from "./sessions/service.js";
import { LensOtlpTelemetry } from "./telemetry/lens-otlp.js";

export interface MessageReplyDeps {
  readonly peers: PeersCapability | undefined;
  /** The local model path, used when the message names no peer. */
  readonly generate: (text: string, options?: GenerateTextOptions) => Promise<string>;
}

export function validateDelegate(
  request: TextRequest,
  peers: PeersCapability | undefined,
): string | undefined {
  const delegate = delegateFrom(request.metadata, request.message.metadata);
  if (delegate.kind === "invalid") throw new RequestMalformedError(delegate.reason);
  if (delegate.kind !== "peer") return undefined;
  if (!peers) {
    throw new RequestMalformedError(
      "Delegation needs capabilities.peers, which this config does not enable.",
    );
  }
  assertAllowedPeer(peers, delegate.peer);
  return delegate.peer;
}

export function createMessageReply(
  deps: MessageReplyDeps,
): (
  request: TextRequest,
  options?: Pick<GenerateTextOptions, "signal" | "observe">,
) => Promise<string> {
  return async (request, options) => {
    const peers = deps.peers;
    const peer = validateDelegate(request, peers);
    if (peer && peers) return await delegateText(peers, peer, request.text);
    return await deps.generate(request.text, {
      ...options,
      requestId: request.message.messageId,
    });
  };
}

export async function bootstrap(argv: string[]): Promise<void> {
  const source = resolveConfigSource(argv, process.env);
  if (!source) {
    throw new Error(
      "No colonist config found. Set COLONIST_CONFIG to the YAML path, set COLONIST_CONFIG_B64 to the base64-encoded YAML, or pass --config <path>, for example configs/colonist.yaml.",
    );
  }
  const config = loadConfigSource(source).config;
  // A file prompt resolves against the config's directory. Inline config has no directory, so
  // fail instead of resolving against the process working directory, which differs per driver.
  if (config.prompt?.file !== undefined && source.kind === "inline") {
    throw new Error(
      "prompt.file needs a config file, but COLONIST_CONFIG_B64 provides none. Use prompt.url or prompt.litellm, or set COLONIST_CONFIG to a mounted file.",
    );
  }
  // Compose before anything listens: a bad capability must never serve a card advertising it.
  const composition = compose(config.capabilities, { env: process.env, config });
  const { baseUrl, apiKey } = readLiteLlmConfig(process.env);
  // Discovery happens after compose: a config without `capabilities.peers` never looks at the
  // gateway. The model info lookup below is the other boot-time request, and only `auto` limits
  // make it.
  const peers = peersCapability(composition);
  const endpoint = process.env.LENS_OTLP_ENDPOINT?.trim();
  const tracingKey = process.env.LITELLM_TRACING_KEY?.trim();
  if (Boolean(endpoint) !== Boolean(tracingKey))
    throw new Error("Set both LENS_OTLP_ENDPOINT and LITELLM_TRACING_KEY to enable tracing.");
  const telemetry =
    endpoint && tracingKey
      ? new LensOtlpTelemetry(
          endpoint,
          tracingKey,
          `cloud-colony-${config.metadata.id}`,
          config.runtime.telemetry.exportTimeoutMs,
        )
      : undefined;
  const agentSpanOptions = {
    name: config.metadata.id,
    attributes: {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": config.metadata.id,
    },
  };

  // The base prompt names only what the composition enabled, so it is built after compose. The
  // optional overlay is loaded before anything listens: an unreadable prompt must not serve a card.
  const tools = composition.enabled.find(({ id }) => id === "tools")?.capability;
  const selectedTools = tools && isToolsCapability(tools) ? tools.tools : [];
  const basePrompt = buildColonyPrompt({
    id: config.metadata.id,
    description: config.metadata.description,
    tools: selectedTools.map(({ name }) => name),
    capabilities: composition.enabled.map(({ id }) => ({
      id,
      description: capabilityManifest(id).description,
    })),
  });
  const promptSource = config.prompt
    ? createPromptSource({
        configFile: configSourceLabel(source),
        prompt: config.prompt,
        env: process.env,
      })
    : undefined;
  const prompts = new PromptStore(basePrompt, promptSource, {
    refreshSeconds: config.prompt?.refreshSeconds ?? 0,
  });
  await prompts.load();

  // Resolved after the prompt load so a broken prompt keeps its existing failure priority. Only an
  // `auto` limit reaches GET /model/info; a warning means thinking fell back to off.
  const modelSettings = await resolveModelSettings(config.model, config.runtime, process.env);
  if (modelSettings.warning) console.warn(modelSettings.warning);

  const { model, models } = createLiteLlmModel(
    baseUrl,
    apiKey,
    config.model.id,
    config.model.name ?? config.model.id,
    modelSettings,
  );
  const generate = createTextGenerator(
    models,
    model,
    prompts,
    selectedTools,
    modelSettings,
    config.runtime,
  );

  // Discovery runs before database ownership is established or the listener opens.
  const served = await withPeerSkills(composition, peers);
  // Durable sessions open before the listener: a bad database path must not serve a card, and
  // recovery has to be scheduled before the first request arrives. Omitted config stays stateless.
  // Node's experimental SQLite warning breaks the stateless CLI contract unless this module is lazy-loaded.
  const opened = config.sessions
    ? await (await import("./sessions/sqlite.js")).openSqliteSessions(config.sessions.storage.path)
    : undefined;
  let sessionGenerator: SessionGenerator | undefined;
  try {
    sessionGenerator = opened
      ? await createSessionGenerator(
          models,
          model,
          prompts,
          selectedTools,
          modelSettings,
          config.runtime,
          opened.storage,
          opened.repository,
          telemetry ? withTelemetry(telemetry, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
        )
      : undefined;
  } catch (error) {
    await opened?.storage.close(BACKGROUND_CONTEXT).catch(() => {});
    throw error;
  }
  const activeSessionGenerator = sessionGenerator;
  const sessions =
    opened && activeSessionGenerator
      ? createSessionService(opened.repository, (turn, observe) =>
          telemetry
            ? telemetry.startSessionTurn(turn.taskId, agentSpanOptions, (span) =>
                activeSessionGenerator.generate(
                  turn,
                  withTelemetry(span, BACKGROUND_CONTEXT),
                  observe,
                ),
              )
            : activeSessionGenerator.generate(turn, BACKGROUND_CONTEXT, observe),
        )
      : undefined;
  // Harness.close owns the shared Pi storage and SQLite connection.
  const closeSessions = sessionGenerator ? () => sessionGenerator.close() : undefined;
  const reply = createMessageReply({
    peers,
    generate: async (text, options) => {
      try {
        if (telemetry) {
          return await telemetry.startSpan(agentSpanOptions, (span) =>
            generate({
              text,
              ...options,
              context: withTelemetry(span, BACKGROUND_CONTEXT),
            }),
          );
        }
        return await generate({ text, ...options, context: BACKGROUND_CONTEXT });
      } catch (error: unknown) {
        // A limit failure already names the limit to raise; only an unexpected error is replaced.
        if (error instanceof ModelRequestError) throw error;
        throw new Error(
          "The model did not answer. Check the LiteLLM base URL, API key, and model access.",
        );
      }
    },
  });

  try {
    // Recovery runs before serving, so a restarted colonist drains accepted turns on arrival.
    await sessions?.start();
  } catch (error) {
    await closeSessions?.().catch(() => {});
    throw error;
  }
  const validateStreamingRequest = (request: TextRequest): void => {
    validateDelegate(request, peers);
  };
  await startA2aServer(
    () => buildAgentCard({ config, composition: served }),
    (card) => createTextMessageHandler(card, reply, sessions, validateStreamingRequest),
    {
      port: config.server.port,
      ...(config.server.baseUrl ? { baseUrl: config.server.baseUrl } : {}),
      shutdownTimeoutMs: config.runtime.shutdown.drainTimeoutMs,
      ...(closeSessions ? { cleanup: closeSessions } : {}),
    },
  );

  // Periodic refresh starts after the listener so the first stdout line stays the A2A banner. The
  // timer is unref'd and stopped on shutdown; prompt metadata is logged, never prompt content.
  prompts.start();
  const stopPrompts = () => prompts.stop();
  process.once("SIGTERM", stopPrompts);
  process.once("SIGINT", stopPrompts);
  const snapshot = prompts.snapshot();
  const promptLabel = promptSource ? `${snapshot.source} ${promptSource.label}` : "base only";
  console.log(`Prompt: ${promptLabel} (sha256 ${snapshot.digest.slice(0, 12)})`);
}

/**
 * The composed peers capability when the config enabled it, otherwise undefined. compose() stays
 * free of network calls; discovery belongs to the caller, below.
 */
function peersCapability(composition: Composition): PeersCapability | undefined {
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  return capability && isPeersCapability(capability) ? capability : undefined;
}

/**
 * Discover the allowed peers and append one delegate skill per reachable peer. The composition is
 * spread rather than mutated, so `buildAgentCard` stays the single card builder and its duplicate
 * id guards still run. Exported so a test serves the card through this path, not a copy of it.
 */
export async function withPeerSkills(
  composition: Composition,
  peers: PeersCapability | undefined,
): Promise<Composition> {
  if (!peers) return composition;
  const discovered = await peers.discover();
  return {
    ...composition,
    cardContributions: [
      ...composition.cardContributions,
      { id: "peers", skills: delegateSkills(discovered) },
    ],
  };
}
