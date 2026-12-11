import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const execFileAsync = promisify(execFile);
const ANSI_ESCAPE = String.fromCharCode(27);
function withinDeadline<T>(promise: Promise<T>, label: string, timeoutMs = 5_000): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function stripAnsi(value: string): string {
  return value.replace(new RegExp(`${ANSI_ESCAPE}\\[[0-?]*[ -/]*[@-~]`, "gu"), "");
}
const config = `apiVersion: cloud-colony/v1
kind: Colonist
metadata:
  id: smoke-test
  description: Smoke-test colonist.
model:
  provider: litellm
  id: qwen4-35b-a3b
  name: Qwen 4 35B A3B
server:
  port: 0
`;

it.each([
  "success",
  "dotenv",
  "reject",
  "client",
  "trace",
  "prompt",
  "langfuse",
  "litellm",
  "inline",
  "limits",
  "auto",
  "truncate",
  "retry",
  "timeout",
  "stream-failure",
  "stream-disconnect",
  "stream-tools",
  "stream-client",
  "stream-success",
])(
  "serves A2A requests with a mock LiteLLM endpoint: %s",
  async (mode) => {
    const result = await execFileAsync(process.execPath, ["tests/fixtures/colonist.mjs", mode], {
      cwd: root,
      encoding: "utf8",
      timeout: mode.startsWith("stream-") ? 35_000 : 10_000,
    });
    if (mode === "stream-failure") {
      expect(result.stderr).toMatch(
        /^Pre-stream error for request invalid-stream: ContentTypeNotSupportedError:/u,
      );
    } else {
      expect(result.stderr).toBe("");
    }
  },
  40_000,
);

it
  .skipIf(spawnSync("uv", ["--version"], { encoding: "utf8" }).status !== 0)
  .each(["success", "failure"])(
  "streams Python A2A artifacts incrementally in grey (%s)",
  async (mode) => {
    const streamStarted = Promise.withResolvers<Record<string, unknown>>();
    const firstArtifactWritten = Promise.withResolvers<void>();
    const releaseFinal = Promise.withResolvers<void>();
    let serverFailure: unknown;

    const server = createServer((request, response) => {
      void (async () => {
        if (request.method === "GET" && request.url === "/v1/agents") {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(
            JSON.stringify([{ agent_id: "colonist", agent_name: "Colonist", description: "" }]),
          );
          return;
        }
        if (
          request.method === "GET" &&
          request.url === "/a2a/colonist/.well-known/agent-card.json"
        ) {
          response.writeHead(200, { "Content-Type": "application/json" });
          response.end(
            JSON.stringify({
              name: "Colonist",
              capabilities: { streaming: true },
            }),
          );
          return;
        }
        if (request.method !== "POST" || request.url !== "/a2a/colonist") {
          response.writeHead(404);
          response.end();
          return;
        }

        let body = "";
        for await (const chunk of request) body += chunk;
        const rpc = JSON.parse(body) as Record<string, unknown>;
        streamStarted.resolve(rpc);
        expect(request.headers.authorization).toBe("Bearer python-stream-test-key");
        expect(request.headers["a2a-version"]).toBe("1.0");
        expect(request.headers.accept).toContain("text/event-stream");
        expect(rpc.method).toBe("SendStreamingMessage");
        const requestId = rpc.id;
        const writeEvent = (result: Record<string, unknown>) =>
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: requestId, result })}\n\n`;
        const writeSplit = async (frame: string) => {
          const middle = Math.floor(frame.length / 2);
          response.write(frame.slice(0, middle));
          const betweenChunks = Promise.withResolvers<void>();
          setImmediate(betweenChunks.resolve);
          await betweenChunks.promise;
          response.write(frame.slice(middle));
        };
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        response.flushHeaders();
        response.write(
          writeEvent({
            task: {
              id: "python-stream-task",
              contextId: "python-stream-context",
              status: { state: "TASK_STATE_SUBMITTED" },
              artifacts: [],
            },
          }),
        );
        response.write(
          writeEvent({
            statusUpdate: {
              taskId: "python-stream-task",
              contextId: "python-stream-context",
              status: { state: "TASK_STATE_WORKING" },
            },
          }),
        );
        await writeSplit(
          writeEvent({
            artifactUpdate: {
              taskId: "python-stream-task",
              contextId: "python-stream-context",
              artifact: {
                artifactId: "python-result",
                name: "result",
                parts: [{ text: "Hello" }],
              },
            },
          }),
        );
        firstArtifactWritten.resolve();
        await withinDeadline(releaseFinal.promise, "Python artifact gate", 15_000);
        if (mode === "failure") {
          response.end(
            writeEvent({
              statusUpdate: {
                taskId: "python-stream-task",
                contextId: "python-stream-context",
                status: { state: "TASK_STATE_FAILED" },
              },
            }),
          );
          return;
        }
        response.write(
          writeEvent({
            artifactUpdate: {
              taskId: "python-stream-task",
              contextId: "python-stream-context",
              artifact: {
                artifactId: "python-result",
                name: "result",
                parts: [{ text: " world!" }],
              },
              append: true,
            },
          }),
        );
        response.write(
          writeEvent({
            artifactUpdate: {
              taskId: "python-stream-task",
              contextId: "python-stream-context",
              artifact: {
                artifactId: "python-result",
                name: "result",
                parts: [{ text: "Goodbye!" }],
              },
              append: false,
              lastChunk: true,
            },
          }),
        );
        response.end(
          writeEvent({
            statusUpdate: {
              taskId: "python-stream-task",
              contextId: "python-stream-context",
              status: {
                state: "TASK_STATE_COMPLETED",
                message: { parts: [{ text: "Goodbye!" }] },
              },
            },
          }),
        );
      })().catch((error: unknown) => {
        serverFailure = error;
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    expect(address && typeof address !== "string").toBe(true);
    if (!address || typeof address === "string") throw new Error("Mock server has no TCP address");
    const origin = `http://127.0.0.1:${address.port}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LITELLM_BASE_URL: `${origin}/v1`,
      LITELLM_API_KEY: "python-stream-test-key",
      FORCE_COLOR: "1",
      TERM: "xterm-256color",
    };
    delete env.NO_COLOR;
    const client = spawn("uv", ["run", "scripts/a2a-chat.py", "colonist"], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const clientClosed = once(client, "close");
    const previewDisplayed = Promise.withResolvers<void>();
    let output = "";
    let errors = "";
    client.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (stripAnsi(output).includes("Hello")) previewDisplayed.resolve();
    });
    client.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      errors += chunk;
    });
    client.stdin.end("1\nHello\n/quit\n");

    try {
      const request = await withinDeadline(
        streamStarted.promise,
        "Python streaming request",
        15_000,
      );
      expect(request.method).toBe("SendStreamingMessage");
      await withinDeadline(firstArtifactWritten.promise, "mock first artifact", 5_000);
      await withinDeadline(previewDisplayed.promise, "Python live artifact output", 15_000);
      const plainBeforeFinal = stripAnsi(output);
      expect(plainBeforeFinal).toContain("Hello");
      expect(plainBeforeFinal).not.toContain("world!");
      const firstText = output.indexOf("Hello");
      const styleStart = output.lastIndexOf("\u001b[", firstText);
      const styleEnd = output.indexOf("m", styleStart);
      expect(output.slice(styleStart, styleEnd + 1)).toMatch(
        new RegExp(`${ANSI_ESCAPE}\\[38;5;\\d+m`, "u"),
      );
      releaseFinal.resolve();
      const [code, signal] = await withinDeadline(clientClosed, "Python client exit", 20_000);
      if (mode === "failure") {
        expect([code, signal]).toEqual([0, null]);
        const plain = stripAnsi(output);
        expect(plain).toContain("Error:");
        expect(plain).not.toContain("Colonist:");
        expect(serverFailure).toBeUndefined();
      } else {
        expect([code, signal]).toEqual([0, null]);
        expect(errors).toBe("");
        const plain = stripAnsi(output);
        expect(plain).toContain("Hello world!");
        expect(plain).toContain("Result revised:\nGoodbye!");
        expect(plain).not.toContain("Colonist: Hello world!Goodbye!");
        expect(plain).not.toContain("Colonist: Goodbye!");
        expect(plain.match(/Goodbye!/gu)).toHaveLength(1);
        expect(serverFailure).toBeUndefined();
      }
    } finally {
      releaseFinal.resolve();
      client.kill("SIGKILL");
      await clientClosed.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
  45_000,
);

it("boots and serves with a model.id LiteLLM does not expose", async () => {
  // The mock accepts any model, so this proves boot and the request path never validate the alias.
  // Rejecting an unknown alias is LiteLLM's job at request time. model.reasoning is auto, so the
  // model-info lookup cannot resolve it and boot reports one warning on stderr.
  const result = await execFileAsync(process.execPath, ["tests/fixtures/colonist.mjs", "success"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, SMOKE_MODEL_ID: "no-such-alias" },
  });
  expect(result.stderr).toContain("model.reasoning: auto fell back to off");
});

it("fails boot with one line when the prompt file is missing", () => {
  const directory = mkdtempSync(join(tmpdir(), "cloud-colony-smoke-prompt-"));
  try {
    const configPath = join(directory, "colonist.yaml");
    writeFileSync(configPath, `${config}prompt:\n  file: roleplay.md\n`);
    const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        COLONIST_CONFIG: configPath,
        COLONIST_CONFIG_B64: undefined,
        LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
        LITELLM_API_KEY: "test-key",
        COLONIST_BASE_URL: undefined,
      },
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `prompt.file ${join(directory, "roleplay.md")}: the file does not exist. Create it or remove prompt.file.\n`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("fails boot when a file prompt arrives through inline config", () => {
  const source = `${config}prompt:\n  file: roleplay.md\n`;
  const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      COLONIST_CONFIG: undefined,
      COLONIST_CONFIG_B64: Buffer.from(source, "utf8").toString("base64"),
      LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
      LITELLM_API_KEY: "test-key",
      COLONIST_BASE_URL: undefined,
    },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe(
    "prompt.file needs a config file, but COLONIST_CONFIG_B64 provides none. Use prompt.url or prompt.litellm, or set COLONIST_CONFIG to a mounted file.\n",
  );
});

it("fails boot with one line when the prompt URL is unreachable", () => {
  const directory = mkdtempSync(join(tmpdir(), "cloud-colony-smoke-prompt-url-"));
  try {
    const configPath = join(directory, "colonist.yaml");
    writeFileSync(
      configPath,
      `${config}prompt:\n  url: http://127.0.0.1:1/roleplay.md\n  timeoutMs: 200\n`,
    );
    const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        COLONIST_CONFIG: configPath,
        COLONIST_CONFIG_B64: undefined,
        LITELLM_BASE_URL: "http://127.0.0.1:1/v1",
        LITELLM_API_KEY: "test-key",
        COLONIST_BASE_URL: undefined,
      },
      timeout: 5_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "prompt.url http://127.0.0.1:1/roleplay.md: could not be reached.\n",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([
  { baseUrl: "", apiKey: "test-key", message: "Set LITELLM_BASE_URL and LITELLM_API_KEY" },
  {
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "",
    message: "Set LITELLM_BASE_URL and LITELLM_API_KEY",
  },
  {
    baseUrl: "invalid",
    apiKey: "test-key",
    message: "LITELLM_BASE_URL must be an HTTP or HTTPS URL",
  },
])(
  "fails before making a request with invalid configuration: $message",
  ({ baseUrl, apiKey, message }) => {
    const directory = mkdtempSync(join(tmpdir(), "cloud-colony-smoke-fail-"));
    try {
      const configPath = join(directory, "colonist.yaml");
      writeFileSync(configPath, config);
      const result = spawnSync(process.execPath, ["dist/agents/colonist/index.js"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          COLONIST_CONFIG: configPath,
          COLONIST_CONFIG_B64: undefined,
          LITELLM_BASE_URL: baseUrl,
          LITELLM_API_KEY: apiKey,
          // An exported override would change the advertised origin these cases assert.
          COLONIST_BASE_URL: undefined,
        },
        timeout: 5_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(
        `${message}${message.startsWith("Set") ? " in .env for development or the process environment." : "."}\n`,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
