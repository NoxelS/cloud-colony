import type { AgentCard } from "@a2a-js/sdk";
import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { createTextMessageHandler } from "./a2a/executor.js";
import { startA2aServer } from "./a2a/server.js";
import type { Composition } from "./capabilities/compose.js";
import { compose } from "./capabilities/compose.js";
import { type ColonistConfig, configPath, loadConfig } from "./config/load.js";
import { readLiteLlmConfig } from "./litellm-config.js";
import { createTextGenerator, systemInstructions, textPart, userMessage } from "./llm/client.js";
import { createLiteLlmModel } from "./llm/model.js";
import { LensOtlpTelemetry } from "./telemetry/lens-otlp.js";

function cardName(id: string): string {
  return id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function cardMetadata(
  config: ColonistConfig,
  composition: Composition,
): Omit<AgentCard, "supportedInterfaces"> {
  return {
    name: cardName(config.metadata.id),
    description: config.metadata.description,
    version: "1.0.0",
    provider: undefined,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      // No capability contributes extensions yet; #8 merges them into the served card.
      extensions: composition.cardContributions.flatMap(
        (entry) => entry.capabilities?.extensions ?? [],
      ),
    },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    signatures: [],
    skills: [
      {
        id: config.metadata.id,
        name: cardName(config.metadata.id),
        description: config.metadata.description,
        tags: [],
        examples: [],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
        securityRequirements: [],
      },
    ],
  };
}

export async function bootstrap(argv: string[]): Promise<void> {
  const file = configPath(argv, process.env);
  const config = loadConfig(file);
  // Compose before anything listens: a bad capability must never serve a card advertising it.
  const composition = compose(config.capabilities, { env: process.env, config });
  const { baseUrl, apiKey } = readLiteLlmConfig(process.env);
  const endpoint = process.env.LENS_OTLP_ENDPOINT?.trim();
  const tracingKey = process.env.LITELLM_TRACING_KEY?.trim();
  if (Boolean(endpoint) !== Boolean(tracingKey))
    throw new Error("Set both LENS_OTLP_ENDPOINT and LITELLM_TRACING_KEY to enable tracing.");
  const telemetry =
    endpoint && tracingKey
      ? new LensOtlpTelemetry(endpoint, tracingKey, `cloud-colony-${config.metadata.id}`)
      : undefined;

  const { model, models } = createLiteLlmModel(baseUrl, apiKey);
  const generate = createTextGenerator(models, model);
  const metadata = cardMetadata(config, composition);

  await startA2aServer(
    metadata,
    (card) =>
      createTextMessageHandler(card, async () => {
        try {
          if (telemetry) {
            return await telemetry.startSpan(
              {
                name: config.metadata.id,
                attributes: {
                  "gen_ai.operation.name": "invoke_agent",
                  "gen_ai.agent.name": config.metadata.id,
                  "gen_ai.system_instructions": JSON.stringify([textPart(systemInstructions)]),
                  "gen_ai.input.messages": JSON.stringify([
                    { role: "user", parts: [textPart(userMessage)] },
                  ]),
                },
              },
              (span) => generate({ context: withTelemetry(span, BACKGROUND_CONTEXT) }),
            );
          }
          return await generate({ context: BACKGROUND_CONTEXT });
        } catch {
          throw new Error("The model did not answer.");
        }
      }),
    {
      port: config.server.port,
      ...(config.server.baseUrl ? { baseUrl: config.server.baseUrl } : {}),
    },
  );
}
