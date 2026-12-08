// Validate documentation links without a dependency. Every markdown file tracked by git (plus
// untracked, non-ignored files) is scanned; a relative link must resolve to a file or directory.
// Every document under docs/ must also be linked from docs/README.md, which is the index.
//
// shortcut: anchors and reference-style links are not checked, and a case-insensitive filesystem
// can hide a Linux CI break; extend this when docs start relying on either.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const index = "docs/README.md";

function markdownFiles() {
  const tracked = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", "*.md"],
    { cwd: root, encoding: "utf8" },
  );
  return tracked.split("\n").filter(Boolean).sort();
}

// Fenced blocks carry examples (curl, YAML, shell) whose brackets are not links. Drop them before
// scanning; `` inside a fence cannot open a new fence, and the triple-backtick form is what the
// repository uses.
function withoutFences(source) {
  return source.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gmu, "");
}

const inlineLink =
  /\[[^\]\n]*\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gu;

function linksIn(source) {
  return [...withoutFences(source).matchAll(inlineLink)].map((match) =>
    match[1].replace(/^<(.*)>$/u, "$1"),
  );
}

function isExternal(target) {
  return (
    target === "" ||
    target.startsWith("/") ||
    target.startsWith("#") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(target)
  );
}

/** The file a link points at, without its fragment or query. */
function targetPath(file, target) {
  const path = target.split("#")[0].split("?")[0];
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // A malformed escape is left as written; existsSync will report it.
  }
  return resolve(root, dirname(file), decoded);
}

const files = markdownFiles();
if (files.length === 0) throw new Error("No markdown files found.");
const broken = [];
const linkedFromIndex = new Set();
for (const file of files) {
  const source = readFileSync(resolve(root, file), "utf8");
  for (const target of linksIn(source)) {
    if (isExternal(target)) continue;
    const resolved = targetPath(file, target);
    if (!existsSync(resolved)) broken.push(`${file}: ${target}`);
    if (file === index) linkedFromIndex.add(resolved);
  }
}

const unindexed = files
  .filter((file) => file.startsWith("docs/") && file !== index)
  .filter((file) => !linkedFromIndex.has(resolve(root, file)));

if (broken.length > 0) {
  throw new Error(`Broken relative links:\n${broken.map((line) => `  ${line}`).join("\n")}`);
}
if (unindexed.length > 0) {
  throw new Error(
    `Documents not linked from ${index}:\n${unindexed.map((file) => `  ${file}`).join("\n")}`,
  );
}

console.log(`Documentation links valid (${files.length} files).`);
