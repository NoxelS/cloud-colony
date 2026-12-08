import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { buildAgentCard } from "./a2a/card.js";
import { createTextMessageHandler } from "./a2a/executor.js";
import { startA2aServer } from "./a2a/server.js";
import { compose } from "./capabilities/compose.js";
import { configPath, loadConfig } from "./config/load.js";
import { readLiteLlmConfig } from "./litellm-config.js";
import { createTextGenerator, systemInstructions, textPart, userMessage } from "./llm/client.js";
import { createLiteLlmModel } from "./llm/model.js";
import { LensOtlpTelemetry } from "./telemetry/lens-otlp.js";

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

  const { model, models } = createLiteLlmModel(
    baseUrl,
    apiKey,
    config.model.id,
    config.model.name ?? config.model.id,
  );
  const generate = createTextGenerator(models, model);

  await startA2aServer(
    () => buildAgentCard({ config, composition }),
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
