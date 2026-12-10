import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  decodeInlineConfig,
  loadConfigSource,
  MAX_INLINE_CONFIG_B64_BYTES,
  parseConfig,
  resolveConfigPath,
  resolveConfigSource,
} from "../src/runtime/config/load.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-colony-config-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const valid = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: my-colonist
  description: A test colonist.
model:
  provider: litellm
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
server:
  port: 8080
`;

function write(name: string, source: string): string {
  const path = join(directory, name);
  writeFileSync(path, source);
  return path;
}

it("parses a valid config", () => {
  const file = write("colonist.yaml", valid);
  const config = parseConfig(file, valid);
  expect(config.metadata.id).toBe("my-colonist");
  expect(config.server.port).toBe(8080);
});
it("accepts an absolute SQLite session database path", () => {
  const source = `${valid}sessions:\n  storage:\n    kind: sqlite\n    path: ${join(directory, "sessions.sqlite")}\n`;
  expect(parseConfig(write("colonist.yaml", source), source).sessions?.storage.kind).toBe("sqlite");
});

it.each(["relative.sqlite", "", `bad${String.fromCharCode(0)}path.sqlite`])(
  "rejects an invalid SQLite session path: %s",
  (path) => {
    const source = `${valid}sessions:\n  storage:\n    kind: sqlite\n    path: ${JSON.stringify(path)}\n`;
    expect(() => parseConfig(write("colonist.yaml", source), source)).toThrow(
      /sessions\.storage\.path/u,
    );
  },
);

it("rejects an unknown top-level key", () => {
  const source = `${valid}unexpected: true\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/Unrecognized key: "unexpected"/u);
});

it("rejects a missing metadata.id", () => {
  const source = valid.replace("  id: my-colonist\n", "");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/metadata\.id/u);
});

it("rejects a missing model.id", () => {
  const source = valid.replace("  id: qwen4-35b-a3b\n", "");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/model\.id/u);
});

it("accepts a model.id LiteLLM does not expose", () => {
  // The alias contract belongs to LiteLLM; a config naming an unknown alias still parses.
  const source = valid.replace("id: qwen4-35b-a3b", "id: no-such-alias");
  const file = write("colonist.yaml", source);
  expect(parseConfig(file, source).model.id).toBe("no-such-alias");
});

it("rejects a bad server.port", () => {
  const source = valid.replace("port: 8080", "port: abc");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/server\.port/u);
});

it("rejects an out-of-range server.port", () => {
  const source = valid.replace("port: 8080", "port: 70000");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/server\.port/u);
});

it("interpolates environment variables", () => {
  process.env.COLONY_TEST_URL = "https://colonist.example.test";
  const source = valid.replace("port: 8080", "port: 8080\n  baseUrl: ${COLONY_TEST_URL}");
  const file = write("colonist.yaml", source);
  try {
    const config = parseConfig(file, source);
    expect(config.server.baseUrl).toBe("https://colonist.example.test");
  } finally {
    delete process.env.COLONY_TEST_URL;
  }
});

it("coerces an interpolated numeric port", () => {
  process.env.COLONY_TEST_PORT = "9090";
  const source = valid.replace("port: 8080", "port: ${COLONY_TEST_PORT}");
  const file = write("colonist.yaml", source);
  try {
    const config = parseConfig(file, source);
    expect(config.server.port).toBe(9090);
  } finally {
    delete process.env.COLONY_TEST_PORT;
  }
});

it("names the unset environment variable with its field path", () => {
  const source = valid.replace("port: 8080", "port: ${COLONY_MISSING}");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/server\.port: COLONY_MISSING/u);
});

it("rejects a model provider other than litellm", () => {
  const source = valid.replace("provider: litellm", "provider: openai");
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/model\.provider: must be "litellm"/u);
});

it("reports a YAML parse error with its real line number", () => {
  const source = `${valid}\tbad-indent: true
`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/line 12/u);
});

it("resolves the config path from --config or COLONIST_CONFIG", () => {
  expect(resolveConfigPath(["--config", "configs/colonist.yaml"], {})).toBe(
    "configs/colonist.yaml",
  );
  expect(resolveConfigPath([], { COLONIST_CONFIG: "from-env.yaml" })).toBe("from-env.yaml");
  expect(resolveConfigPath([], {})).toBeUndefined();
});

it("prefers a config file over the inline variable", () => {
  const source = resolveConfigSource([], {
    COLONIST_CONFIG: "from-env.yaml",
    COLONIST_CONFIG_B64: "Zm9v",
  });
  expect(source).toEqual({ kind: "file", path: `${process.cwd()}/from-env.yaml` });
});

it("falls back to COLONIST_CONFIG_B64", () => {
  expect(resolveConfigSource([], { COLONIST_CONFIG_B64: " Zm9v " })).toEqual({
    kind: "inline",
    source: "Zm9v",
  });
});

it("parses an inline config from base64", () => {
  const encoded = Buffer.from(valid, "utf8").toString("base64");
  const source = resolveConfigSource([], { COLONIST_CONFIG_B64: encoded });
  if (!source) throw new Error("expected an inline source");
  const { config } = loadConfigSource(source, {});
  expect(config.metadata.id).toBe("my-colonist");
  expect(config.server.port).toBe(8080);
});

it.each([
  ["not base64", "not base64!", /not valid base64/u],
  ["a truncated group", "Zm9vY", /not valid base64/u],
  ["non-UTF-8 bytes", Buffer.from([0xff, 0xfe]).toString("base64"), /does not decode to UTF-8/u],
  ["an empty document", Buffer.from(" \n", "utf8").toString("base64"), /empty document/u],
])("rejects inline config with %s", (_name, encoded, message) => {
  expect(() => decodeInlineConfig(encoded)).toThrow(message);
});

it("rejects an inline config over the OpenShell environment limit", () => {
  const encoded = "A".repeat(MAX_INLINE_CONFIG_B64_BYTES + 4);
  expect(() => decodeInlineConfig(encoded)).toThrow(/limits one environment value to 8192 bytes/u);
});

it("names COLONIST_CONFIG_B64 in an inline parse error", () => {
  const encoded = Buffer.from(valid.replace("port: 8080", "port: abc"), "utf8").toString("base64");
  const source = resolveConfigSource([], { COLONIST_CONFIG_B64: encoded });
  if (!source) throw new Error("expected an inline source");
  expect(() => loadConfigSource(source, {})).toThrow(/COLONIST_CONFIG_B64: server\.port/u);
});

it("rejects an unknown capability id and lists the valid ones", () => {
  const source = `${valid}capabilities:\n  bogus: {}\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /capabilities: unknown capability 'bogus'\. Valid capabilities are 'memory', 'tools', 'mcp', 'peers'\./u,
  );
});

it("accepts an absent and an empty capabilities block", () => {
  expect(parseConfig(write("colonist.yaml", valid), valid).capabilities).toBeUndefined();
  const empty = `${valid}capabilities: {}\n`;
  expect(parseConfig(write("empty.yaml", empty), empty).capabilities).toEqual({});
});

it("validates a capability block against its own schema", () => {
  const source = `${valid}capabilities:\n  mcp:\n    endpoint: http://mcp.example.test\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /capabilities\.mcp: Unrecognized key: "endpoint"/u,
  );
});

it("takes the advertised origin from COLONIST_BASE_URL", () => {
  const file = write("colonist.yaml", valid);
  const config = parseConfig(file, valid, { COLONIST_BASE_URL: "http://127.0.0.1:8081/" });
  expect(config.server.baseUrl).toBe("http://127.0.0.1:8081/");
});

it("keeps a configured baseUrl when COLONIST_BASE_URL is unset", () => {
  const source = valid.replace(
    "  port: 8080\n",
    "  port: 8080\n  baseUrl: https://colonist.example.test/\n",
  );
  const file = write("colonist.yaml", source);
  expect(parseConfig(file, source, {}).server.baseUrl).toBe("https://colonist.example.test/");
});

it("accepts an absent prompt block", () => {
  const file = write("colonist.yaml", valid);
  expect(parseConfig(file, valid).prompt).toBeUndefined();
});

it("accepts a file prompt and applies its defaults", () => {
  const source = `${valid}prompt:\n  file: prompts/roleplay.md\n`;
  const file = write("colonist.yaml", source);
  expect(parseConfig(file, source).prompt).toEqual({
    file: "prompts/roleplay.md",
    format: "text",
    timeoutMs: 5000,
    maxBytes: 32 * 1024,
    refreshSeconds: 0,
  });
});

it("rejects a prompt block without a source", () => {
  const source = `${valid}prompt:\n  maxBytes: 1024\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /prompt: must set exactly one prompt source: file, url, litellm\./u,
  );
});

it("rejects both prompt sources at once", () => {
  const source = `${valid}prompt:\n  file: roleplay.md\n  url: https://prompts.example.test/roleplay.md\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /prompt: must set exactly one prompt source; remove the extra one\./u,
  );
});

it("rejects an empty prompt path", () => {
  const source = `${valid}prompt:\n  file: ""\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/prompt\.file: must name a prompt file\./u);
});

it("bounds prompt maxBytes", () => {
  for (const maxBytes of [0, 65_537]) {
    const source = `${valid}prompt:\n  file: roleplay.md\n  maxBytes: ${maxBytes}\n`;
    const file = write("colonist.yaml", source);
    expect(() => parseConfig(file, source)).toThrow(/prompt\.maxBytes/u);
  }
});

it("rejects a negative prompt refresh interval", () => {
  const source = `${valid}prompt:\n  file: roleplay.md\n  refreshSeconds: -1\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/prompt\.refreshSeconds/u);
});

it("accepts a URL prompt with its transport defaults", () => {
  const source = `${valid}prompt:\n  url: https://cloud.langfuse.com/api/public/v2/prompts/roleplay?label=production\n`;
  const file = write("colonist.yaml", source);
  expect(parseConfig(file, source).prompt).toMatchObject({
    url: "https://cloud.langfuse.com/api/public/v2/prompts/roleplay?label=production",
    format: "text",
    timeoutMs: 5000,
    maxBytes: 32 * 1024,
    refreshSeconds: 0,
  });
});

it("accepts a Langfuse prompt with basic auth", () => {
  const source = `${valid}prompt:
  url: https://cloud.langfuse.com/api/public/v2/prompts/roleplay?label=production
  format: langfuse
  basicAuth:
    username: \${LANGFUSE_PUBLIC_KEY}
    password: \${LANGFUSE_SECRET_KEY}
  timeoutMs: 1000
  refreshSeconds: 300
`;
  const file = write("colonist.yaml", source);
  process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
  process.env.LANGFUSE_SECRET_KEY = "sk-test";
  try {
    expect(parseConfig(file, source).prompt).toMatchObject({
      format: "langfuse",
      basicAuth: { username: "pk-test", password: "sk-test" },
      timeoutMs: 1000,
      refreshSeconds: 300,
    });
  } finally {
    delete process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.LANGFUSE_SECRET_KEY;
  }
});

it.each([
  ["file:", "file:///etc/passwd"],
  ["data:", "data:text/plain,roleplay"],
  ["embedded credentials", "https://user:secret@prompts.example.test/roleplay.md"],
  ["a fragment", "https://prompts.example.test/roleplay.md#section"],
])("rejects a prompt URL with %s", (_name, url) => {
  const source = `${valid}prompt:\n  url: ${url}\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/prompt\.url: must be an HTTP or HTTPS URL/u);
});

it("rejects URL-only fields on a file prompt", () => {
  for (const block of [
    "  format: langfuse\n",
    "  basicAuth:\n    username: user\n    password: pass\n",
    "  headers:\n    X-Api-Key: secret\n",
  ]) {
    const source = `${valid}prompt:\n  file: roleplay.md\n${block}`;
    const file = write("colonist.yaml", source);
    expect(() => parseConfig(file, source)).toThrow(/is only valid with prompt\.url\./u);
  }
});

it("rejects basicAuth together with an Authorization header", () => {
  const source = `${valid}prompt:
  url: https://prompts.example.test/roleplay.md
  basicAuth:
    username: user
    password: pass
  headers:
    authorization: Bearer token
`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /prompt\.basicAuth: cannot be combined with an explicit Authorization header\./u,
  );
});

it("requires auth for a Langfuse prompt", () => {
  const source = `${valid}prompt:\n  url: https://cloud.langfuse.com/api/public/v2/prompts/roleplay\n  format: langfuse\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /prompt\.basicAuth: is required with format: langfuse\./u,
  );
});

it("accepts an explicit Authorization header instead of basicAuth", () => {
  const source = `${valid}prompt:
  url: https://cloud.langfuse.com/api/public/v2/prompts/roleplay
  format: langfuse
  headers:
    Authorization: Bearer token
`;
  const file = write("colonist.yaml", source);
  expect(parseConfig(file, source).prompt?.headers).toEqual({ Authorization: "Bearer token" });
});

it("rejects an invalid header name", () => {
  const source = `${valid}prompt:\n  url: https://prompts.example.test/roleplay.md\n  headers:\n    "bad header": value\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/must be a valid HTTP header name\./u);
});

it("bounds the prompt request timeout", () => {
  for (const timeoutMs of [0, 30_001]) {
    const source = `${valid}prompt:\n  url: https://prompts.example.test/roleplay.md\n  timeoutMs: ${timeoutMs}\n`;
    const file = write("colonist.yaml", source);
    expect(() => parseConfig(file, source)).toThrow(/prompt\.timeoutMs/u);
  }
});

it("accepts a LiteLLM prompt with a version and environment", () => {
  const source = `${valid}prompt:
  litellm:
    promptId: colonist-roleplay
    version: 3
    environment: production
  timeoutMs: 1000
  refreshSeconds: 300
`;
  const file = write("colonist.yaml", source);
  expect(parseConfig(file, source).prompt).toMatchObject({
    litellm: { promptId: "colonist-roleplay", version: 3, environment: "production" },
    timeoutMs: 1000,
    refreshSeconds: 300,
  });
});

it("requires a LiteLLM promptId", () => {
  const source = `${valid}prompt:\n  litellm:\n    version: 3\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/prompt\.litellm\.promptId/u);
});

it.each([
  ["a slash", "folder/roleplay"],
  ["a traversal segment", ".."],
  ["a leading dot", ".roleplay"],
])("rejects a LiteLLM prompt id with %s", (_name, promptId) => {
  const source = `${valid}prompt:\n  litellm:\n    promptId: "${promptId}"\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(/prompt\.litellm\.promptId/u);
});

it("rejects a versioned LiteLLM prompt id next to version", () => {
  const source = `${valid}prompt:\n  litellm:\n    promptId: colonist-roleplay.v2\n    version: 3\n`;
  const file = write("colonist.yaml", source);
  expect(() => parseConfig(file, source)).toThrow(
    /prompt\.litellm\.promptId: must not include a \.vN suffix when prompt\.litellm\.version is set\./u,
  );
});

it("rejects URL-only fields on a LiteLLM prompt", () => {
  for (const block of [
    "  format: langfuse\n",
    "  basicAuth:\n    username: user\n    password: pass\n",
    "  headers:\n    X-Api-Key: secret\n",
  ]) {
    const source = `${valid}prompt:\n  litellm:\n    promptId: roleplay\n${block}`;
    const file = write("colonist.yaml", source);
    expect(() => parseConfig(file, source)).toThrow(/is only valid with prompt\.url\./u);
  }
});

it("bounds LiteLLM prompt version and environment", () => {
  for (const selection of ["version: 0", 'environment: ""']) {
    const source = `${valid}prompt:\n  litellm:\n    promptId: roleplay\n    ${selection}\n`;
    const file = write("colonist.yaml", source);
    expect(() => parseConfig(file, source)).toThrow(/prompt\.litellm/u);
  }
});

it("applies the model and runtime limit defaults", () => {
  const config = parseConfig(write("colonist.yaml", valid), valid);
  expect(config.model).toMatchObject({
    contextWindow: 131_072,
    maxTokens: 16_384,
    reasoning: "auto",
    thinkingLevel: "medium",
    compat: { maxTokensField: "max_tokens" },
  });
  expect(config.runtime).toEqual({
    stream: { timeoutMs: 600_000, maxRetries: 3, maxRetryDelayMs: 60_000 },
    retry: { enabled: false, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 },
    compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    shutdown: { drainTimeoutMs: 610_000 },
    telemetry: { exportTimeoutMs: 10_000 },
    modelInfoTimeoutMs: 5_000,
  });
});

it("accepts auto for the three resolvable limits", () => {
  const source = valid.replace(
    "  name: Qwen 4 35B A3B\n",
    "  name: Qwen 4 35B A3B\n  contextWindow: auto\n  maxTokens: auto\n  reasoning: auto\n",
  );
  const config = parseConfig(write("colonist.yaml", source), source);
  expect(config.model).toMatchObject({
    contextWindow: "auto",
    maxTokens: "auto",
    reasoning: "auto",
  });
});

it("rejects a maxTokens that leaves no answer room in the context window", () => {
  const source = `${valid.replace(
    "  name: Qwen 4 35B A3B\n",
    "  name: Qwen 4 35B A3B\n  contextWindow: 32768\n  maxTokens: 20000\n",
  )}runtime:
  compaction:
    keepRecentTokens: 1000
`;
  expect(() => parseConfig(write("colonist.yaml", source), source)).toThrow(
    /model\.maxTokens: must be at most contextWindow - runtime\.compaction\.reserveTokens \(16384\)\./u,
  );
});

it("rejects a compaction keep window that does not fit the context window", () => {
  const source = valid.replace(
    "  name: Qwen 4 35B A3B\n",
    "  name: Qwen 4 35B A3B\n  contextWindow: 30000\n  maxTokens: 100\n",
  );
  expect(() => parseConfig(write("colonist.yaml", source), source)).toThrow(
    /runtime\.compaction\.keepRecentTokens: must leave runtime\.compaction\.reserveTokens room within model\.contextWindow \(13616\)\./u,
  );
});

it("accepts a compaction keep window larger than the context when compaction is off", () => {
  const source = valid.replace(
    "  name: Qwen 4 35B A3B\n",
    "  name: Qwen 4 35B A3B\n  contextWindow: 30000\n  maxTokens: 100\n",
  );
  const config = parseConfig(
    write("colonist.yaml", `${source}runtime:\n  compaction:\n    enabled: false\n`),
    `${source}runtime:\n  compaction:\n    enabled: false\n`,
  );
  expect(config.runtime.compaction.enabled).toBe(false);
});

it("rejects a thinking budget that leaves too little answer room", () => {
  const source = valid.replace(
    "  name: Qwen 4 35B A3B\n",
    `  name: Qwen 4 35B A3B
  maxTokens: 4096
  thinkingBudgets:
    medium: 4096
  compat:
    thinkingTokenBudgetField: thinking_budget
`,
  );
  expect(() => parseConfig(write("colonist.yaml", source), source)).toThrow(
    /model\.thinkingBudgets\.medium: must leave at least 1024 answer tokens under model\.maxTokens\./u,
  );
});

it("rejects thinkingBudgets without a provider field", () => {
  const source = valid.replace(
    "  name: Qwen 4 35B A3B\n",
    "  name: Qwen 4 35B A3B\n  thinkingBudgets:\n    medium: 2048\n",
  );
  expect(() => parseConfig(write("colonist.yaml", source), source)).toThrow(
    /model\.thinkingBudgets: needs model\.compat\.thinkingTokenBudgetField to name the provider request field\./u,
  );
});

it("rejects a shutdown drain below the stream timeout", () => {
  const source = `${valid}runtime:
  stream:
    timeoutMs: 1000
  shutdown:
    drainTimeoutMs: 500
`;
  expect(() => parseConfig(write("colonist.yaml", source), source)).toThrow(
    /runtime\.shutdown\.drainTimeoutMs: must be at least runtime\.stream\.timeoutMs\./u,
  );
});

it("skips the cross-field checks for an auto context window", () => {
  const source = valid.replace(
    "  name: Qwen 4 35B A3B\n",
    "  name: Qwen 4 35B A3B\n  contextWindow: auto\n  maxTokens: 999999\n",
  );
  expect(parseConfig(write("colonist.yaml", source), source).model.maxTokens).toBe(999_999);
});

it("defaults the peers timeouts", () => {
  const source = `${valid}capabilities:\n  peers:\n    allow: [hello-world]\n`;
  const config = parseConfig(write("colonist.yaml", source), source);
  expect(config.capabilities?.peers).toMatchObject({
    discoveryTimeoutMs: 5_000,
    requestTimeoutMs: 600_000,
  });
});
