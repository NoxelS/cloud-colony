import { RequestMalformedError } from "@a2a-js/sdk/errors";
import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { buildAgentCard } from "./a2a/card.js";
import { createTextMessageHandler } from "./a2a/executor.js";
import { startA2aServer } from "./a2a/server.js";
import { type Composition, compose } from "./capabilities/compose.js";
import {
  delegateSkills,
  delegateText,
  isPeersCapability,
  type PeersCapability,
} from "./capabilities/peers/directory.js";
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
  // The peers capability is the only one that reaches the network, and discovery happens after
  // compose: a config without `capabilities.peers` never looks at the gateway.
  const peers = peersCapability(composition);
  const endpoint = process.env.LENS_OTLP_ENDPOINT?.trim();
  const tracingKey = process.env.LITELLM_TRACING_KEY?.trim();
  if (Boolean(endpoint) !== Boolean(tracingKey))
    throw new Error("Set both LENS_OTLP_ENDPOINT and LITELLM_TRACING_KEY to enable tracing.");
  const telemetry =
    endpoint && tracingKey
      ? new LensOtlpTelemetry(endpoint, tracingKey, `cloud-colony-${config.metadata.id}`)
      : undefined;

  const { model, models } = createLiteLlmModel(baseUrl, apiKey, config.model.name);
  const generate = createTextGenerator(models, model);

  // Discovery runs before the listener opens: the card must already name the peers that answered.
  const served = await withDiscoveredPeers(composition, peers);

  await startA2aServer(
    () => buildAgentCard({ config, composition: served }),
    (card) =>
      createTextMessageHandler(card, async (text, message) => {
        const delegate = message.metadata?.delegate;
        // Delegation is opt-in per message: a colonist that may delegate still answers its own
        // prompts. Only a message that names a peer is forwarded.
        if (delegate !== undefined && !peers) {
          throw new RequestMalformedError(
            "Delegation needs capabilities.peers, which this config does not enable.",
          );
        }
        if (peers && typeof delegate === "string") {
          return await delegateText(peers, delegate, text);
        }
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
 * id guards still run.
 */
async function withDiscoveredPeers(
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
