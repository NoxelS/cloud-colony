import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { PromptInput } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildColonyPrompt,
  composePrompt,
  createPromptSnapshot,
  OPERATOR_SECTION,
  promptDigest,
  promptExtension,
  withPeerCallerNote,
} from "../src/runtime/llm/prompt.js";
import {
  createPromptSource,
  FilePromptSource,
  PromptStore,
  resolvePromptFile,
} from "../src/runtime/llm/prompt-source.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cloud-colony-prompt-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const input = {
  id: "colonist",
  description: "Returns a model-generated greeting.",
  capabilities: [{ id: "peers", description: "Delegate to another colonist." }],
};

it("builds a base prompt from identity and the enabled capabilities", () => {
  const prompt = buildColonyPrompt(input);
  expect(prompt).toContain("You are the colonist `colonist`.");
  expect(prompt).toContain("Returns a model-generated greeting.");
  expect(prompt).toContain("- peers: Delegate to another colonist.");
  expect(prompt).toContain("## Response contract");
  expect(prompt).toContain("## Runtime rules");
});

it("says so when no optional capability is enabled", () => {
  const prompt = buildColonyPrompt({ ...input, capabilities: [] });
  expect(prompt).toContain("No optional capabilities are enabled.");
  expect(prompt).not.toContain("- peers:");
});

it("composes the overlay after the base", () => {
  expect(composePrompt({ base: "base", operator: "operator" })).toBe("base\n\noperator");
  expect(composePrompt({ base: "base" })).toBe("base");
});

it("adds a per-turn caller note only when peers are available", () => {
  const snapshot = createPromptSnapshot("base", undefined);
  expect(withPeerCallerNote(snapshot, "colonist-b", false)).toBe(snapshot);
  expect(withPeerCallerNote(snapshot, undefined, true)).toBe(snapshot);
  const noted = withPeerCallerNote(snapshot, "colonist-b", true);
  expect(noted.base).toContain("This request came from colonist `colonist-b`.");
  expect(noted.base).toContain("do not call `colonist-b` back");
  expect(noted.digest).toBe(promptDigest(noted.base));
});

it("hashes the rendered prompt and records its source", () => {
  const base = "base";
  const withOverlay = createPromptSnapshot(base, { text: "operator", source: "file" });
  expect(withOverlay.source).toBe("file");
  expect(withOverlay.digest).toBe(promptDigest("base\n\noperator"));
  expect(withOverlay.digest).toMatch(/^[a-f0-9]{64}$/u);

  const baseOnly = createPromptSnapshot(base, undefined);
  expect(baseOnly.source).toBe("none");
  expect(baseOnly.operator).toBeUndefined();
  expect(baseOnly.digest).toBe(promptDigest(base));
});

it("renders the base and the overlay as ordered, untagged sections", async () => {
  const extension = promptExtension(
    createPromptSnapshot("base", { text: "operator", source: "file" }),
  );
  expect(extension.sections?.map(({ key }) => key)).toEqual(["colony", OPERATOR_SECTION]);
  const rendered = await Promise.all(
    (extension.sections ?? []).map((entry) =>
      entry.render({} as unknown as PromptInput, {} as unknown as Context),
    ),
  );
  expect(rendered).toEqual(["base", "operator"]);
});

it("renders only the base section without an overlay", () => {
  const extension = promptExtension(createPromptSnapshot("base", undefined));
  expect(extension.sections?.map(({ key }) => key)).toEqual(["colony"]);
});

it("loads a UTF-8 file, strips a BOM, and normalizes line endings", async () => {
  const path = join(directory, "roleplay.md");
  writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\r\nb\rc")]));
  const loaded = await new FilePromptSource(path, 64).load();
  expect(loaded).toEqual({ text: "a\nb\nc", source: "file" });
});

it("rejects a missing prompt file with one actionable line", async () => {
  const path = join(directory, "missing.md");
  await expect(new FilePromptSource(path, 64).load()).rejects.toThrow(
    `prompt.file ${path}: the file does not exist. Create it or remove prompt.file.`,
  );
});

it("rejects empty and whitespace-only prompts", async () => {
  const path = join(directory, "empty.md");
  writeFileSync(path, " \n\t\n");
  await expect(new FilePromptSource(path, 64).load()).rejects.toThrow(
    `prompt.file ${path}: is empty. Add operator instructions or remove prompt.file.`,
  );
});

it("rejects raw bytes over maxBytes", async () => {
  const path = join(directory, "large.md");
  writeFileSync(path, "abcd");
  await expect(new FilePromptSource(path, 3).load()).rejects.toThrow(
    `prompt.file ${path}: 4 bytes exceeds prompt.maxBytes (3). Shorten the file or raise prompt.maxBytes.`,
  );
});

it("rejects invalid UTF-8", async () => {
  const path = join(directory, "binary.md");
  writeFileSync(path, Buffer.from([0xff]));
  await expect(new FilePromptSource(path, 64).load()).rejects.toThrow(
    `prompt.file ${path}: is not valid UTF-8. Save the overlay as UTF-8 text.`,
  );
});

it("resolves a relative prompt file beside the config file", () => {
  expect(resolvePromptFile("/etc/colonist/colonist.yaml", "prompts/roleplay.md")).toBe(
    "/etc/colonist/prompts/roleplay.md",
  );
  expect(resolvePromptFile("/etc/colonist/colonist.yaml", "/mnt/prompt.md")).toBe("/mnt/prompt.md");
});

it("builds the file source the config names", () => {
  const source = createPromptSource({
    configFile: "/etc/colonist/colonist.yaml",
    prompt: {
      file: "prompts/roleplay.md",
      format: "text",
      timeoutMs: 5000,
      maxBytes: 100,
      refreshSeconds: 0,
    },
    env: {},
  });
  expect(source).toBeInstanceOf(FilePromptSource);
  expect(source.label).toBe("/etc/colonist/prompts/roleplay.md");
});

it("loads once at boot and replaces the overlay on refresh", async () => {
  let text = "first";
  const source = {
    kind: "file" as const,
    label: "memory",
    load: async () => ({ text, source: "file" as const }),
  };
  const store = new PromptStore("base", source);
  expect((await store.load()).operator).toBe("first");
  text = "second";
  await store.refresh();
  expect(store.snapshot().operator).toBe("second");
  expect(store.snapshot().digest).toBe(promptDigest("base\n\nsecond"));
  store.stop();
});

it("keeps the last known good prompt and warns when refresh fails", async () => {
  let fail = false;
  const source = {
    kind: "file" as const,
    label: "/etc/colonist/roleplay.md",
    load: async () => {
      if (fail) throw new Error("the file could not be read (EACCES).");
      return { text: "last good", source: "file" as const };
    },
  };
  const warnings: string[] = [];
  const store = new PromptStore("base", source, { warn: (message) => warnings.push(message) });
  await store.load();
  fail = true;
  await store.refresh();
  expect(store.snapshot().operator).toBe("last good");
  expect(warnings).toEqual([
    "Prompt refresh failed for /etc/colonist/roleplay.md: the file could not be read (EACCES). Keeping the last known good prompt.",
  ]);
  store.stop();
});

it("coalesces overlapping refreshes into one load", async () => {
  const pending = Promise.withResolvers<{ text: string; source: "file" }>();
  let loads = 0;
  const source = {
    kind: "file" as const,
    label: "memory",
    load: () => {
      loads += 1;
      return pending.promise;
    },
  };
  const store = new PromptStore("base", source);
  const first = store.refresh();
  const second = store.refresh();
  expect(loads).toBe(1);
  expect(second).toBe(first);
  pending.resolve({ text: "loaded", source: "file" });
  await first;
  expect(store.snapshot().operator).toBe("loaded");
  store.stop();
});

it("stops the refresh timer and ignores refreshes after shutdown", async () => {
  vi.useFakeTimers();
  try {
    let text = "first";
    let loads = 0;
    const source = {
      kind: "file" as const,
      label: "memory",
      load: async () => {
        loads += 1;
        return { text, source: "file" as const };
      },
    };
    const store = new PromptStore("base", source, { refreshSeconds: 1 });
    await store.load();
    store.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loads).toBe(2);
    store.stop();
    text = "after stop";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(loads).toBe(2);
    await store.refresh();
    expect(store.snapshot().operator).toBe("first");
  } finally {
    vi.useRealTimers();
  }
});
