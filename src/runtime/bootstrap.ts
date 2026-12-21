import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { buildAgentCard } from "./a2a/card.js";
import { createTextMessageHandler, type TextRequest } from "./a2a/executor.js";
import { startA2aServer } from "./a2a/server.js";
import { type Composition, compose } from "./capabilities/compose.js";
import { capabilityManifest } from "./capabilities/contract.js";
import { connectMcp } from "./capabilities/mcp/client.js";
import { isMcpCapability } from "./capabilities/mcp/index.js";
import {
  isPeersCapability,
  type PeersCapability,
  type PeerTarget,
} from "./capabilities/peers/directory.js";
import { createSpeakToColonistTool } from "./capabilities/peers/tool.js";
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
  /** The local model path. Every A2A message reaches it; a colonist never forwards one. */
  readonly generate: (
    text: string,
    options?: GenerateTextOptions & { readonly peerOrigin?: string },
  ) => Promise<string>;
}

/**
 * The reply the colonist gives a `SendMessage`: always the local model's text, with the immediate
 * requester passed through so the peer tool can refuse to call it back.
 */
export function createMessageReply(
  deps: MessageReplyDeps,
): (
  request: TextRequest,
  options?: Pick<GenerateTextOptions, "signal" | "observe">,
) => Promise<string> {
  return async (request, options) =>
    await deps.generate(request.text, {
      ...options,
      ...(request.peerOrigin ? { peerOrigin: request.peerOrigin } : {}),
      requestId: request.message.messageId,
    });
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
  // Composition stays offline. Only enabled capabilities discover their directories.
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

  // Discovery and `auto` model limits are independent boot-time requests; run them together. A
  // discovery failure is already logged and omitted, so it never keeps the listener closed.
  const discovery: Promise<PeerTarget[]> = peers ? peers.discover() : Promise.resolve([]);
  const settings = resolveModelSettings(config.model, config.runtime, process.env);
  // A prompt failure keeps its existing priority over a model-limit warning, so the settings
  // rejection is observed without awaiting it yet.
  settings.catch(() => undefined);
  const directory = await discovery;

  // The base prompt names only what the composition enabled and what discovery resolved. The
  // optional overlay is loaded before anything listens: an unreadable prompt must not serve a card.
  const tools = composition.enabled.find(({ id }) => id === "tools")?.capability;
  const selectedTools = tools && isToolsCapability(tools) ? tools.tools : [];
  const peerTool =
    peers && directory.length > 0
      ? createSpeakToColonistTool({ peers, directory, caller: config.metadata.id })
      : undefined;
  await using startup = new AsyncDisposableStack();
  const capability = composition.enabled.find(({ id }) => id === "mcp")?.capability;
  const mcp =
    capability && isMcpCapability(capability) && capability.allow.length
      ? await connectMcp(capability.allow, baseUrl, apiKey, process.env)
      : undefined;
  if (mcp) startup.defer(mcp.close);
  const agentTools = [...selectedTools, ...(peerTool ? [peerTool] : []), ...(mcp?.tools ?? [])];
  const basePrompt = buildColonyPrompt({
    id: config.metadata.id,
    description: config.metadata.description,
    tools: agentTools.map(({ name }) => name),
    capabilities: composition.enabled.map(({ id }) => ({
      id,
      description: capabilityManifest(id).description,
    })),
    peers: directory,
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

  const modelSettings = await settings;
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
    agentTools,
    modelSettings,
    config.runtime,
  );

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
          agentTools,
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
  if (sessionGenerator) startup.defer(() => sessionGenerator.close());
  const reply = createMessageReply({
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

  await sessions?.start();
  // The listener takes ownership of cleanup, including failures during bind.
  const resources = startup.move();
  await startA2aServer(
    () => buildAgentCard({ config, composition }),
    (card) =>
      sessions
        ? createTextMessageHandler(card, reply, sessions)
        : createTextMessageHandler(card, reply),
    {
      port: config.server.port,
      ...(config.server.baseUrl ? { baseUrl: config.server.baseUrl } : {}),
      shutdownTimeoutMs: config.runtime.shutdown.drainTimeoutMs,
      cleanup: () => resources.disposeAsync(),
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
 * free of network calls; discovery belongs to the caller.
 */
function peersCapability(composition: Composition): PeersCapability | undefined {
  const capability = composition.enabled.find(({ id }) => id === "peers")?.capability;
  return capability && isPeersCapability(capability) ? capability : undefined;
}
