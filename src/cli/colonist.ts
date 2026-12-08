import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { toJSONSchema } from "zod";
import { compose } from "../runtime/capabilities/compose.js";
import { loadConfig } from "../runtime/config/load.js";
import { colonistSchema } from "../runtime/config/schema.js";

function usage(): string {
  return [
    "Usage:",
    "  pnpm colonist config check <path>      Validate a colonist YAML config.",
    "  pnpm colonist config explain <path>    Print the resolved config and what it enables.",
    "  pnpm colonist schema [--out <file>]    Print the JSON schema for the colonist config.",
    "",
    "Note: the JSON schema cannot express the server.baseUrl origin refinement",
    "(HTTP/HTTPS origin with no path, query, or fragment); config check enforces it.",
  ].join("\n");
}

function main(argv: string[]): void {
  const [command, ...rest] = argv;
  if (command === "config" && (rest[0] === "check" || rest[0] === "explain")) {
    const verb = rest[0];
    const file = requirePath(`config ${verb}`, rest[1]);
    if (verb === "explain") {
      explain(file);
      return;
    }
    loadConfig(file);
    console.log(`${file}: valid colonist config.`);
    return;
  }
  if (command === "schema") {
    const outIndex = rest.indexOf("--out");
    const out = outIndex === -1 ? undefined : rest[outIndex + 1];
    if (outIndex !== -1 && (!out || out.startsWith("-"))) {
      throw new Error("--out requires a file path.");
    }
    const schema = toJSONSchema(colonistSchema, { target: "draft-2020-12" });
    const json = `${JSON.stringify(schema, null, 2)}\n`;
    if (out) {
      writeFileSync(resolve(out), json);
      console.log(`Wrote ${out}.`);
    } else {
      process.stdout.write(json);
    }
    return;
  }
  throw new Error(`Unknown command: ${command ?? "(none)"}.\n${usage()}`);
}

main(process.argv.slice(2));
