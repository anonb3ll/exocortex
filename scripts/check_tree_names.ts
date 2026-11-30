// Fail if any tracked file contains one of the operator's personal identifiers.
// Matching is by digest (scripts/identity-match.ts). A hit prints path:line,
// never the text. Entry point: scripts/check_tree_names.sh.
//
//   bun scripts/check_tree_names.ts [--dir DIR] [--digests FILE]
//
// Default: the tracked files (git ls-files) of the repository holding this
// script. --dir walks every file under DIR instead (Cloud Build's git-archive
// upload has no index), skipping .git, .ci, node_modules and dist.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { loadDigests, Matcher } from "./identity-match";

// Paths (relative to the scanned root) that may contain a match. Empty on
// purpose: add one only for a file that must carry an identifier, and say why.
const ALLOW = new Set<string>([]);
const SKIP_DIRS = new Set([".git", ".ci", "node_modules", "dist"]);

function usage(): never {
  console.error("usage: check_tree_names.ts [--dir DIR] [--digests FILE]");
  process.exit(2);
}

let dir = "";
let digestsPath = "";
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const value = args[i + 1];
  if (args[i] === "--dir" && value) dir = value;
  else if (args[i] === "--digests" && value) digestsPath = value;
  else usage();
  i++;
}

let matcher: Matcher;
try {
  matcher = new Matcher(loadDigests(digestsPath || undefined));
} catch (err) {
  console.error(`check_tree_names: ${(err as Error).message}`);
  process.exit(2);
}

function walk(root: string, sub = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, sub), { withFileTypes: true })) {
    const path = sub ? `${sub}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      // Generated or installed output, skipped at the top level only.
      if (!(sub === "" && SKIP_DIRS.has(entry.name))) out.push(...walk(root, path));
    } else if (entry.isFile()) {
      out.push(path);
    }
  }
  return out;
}

let base: string;
let files: string[];
if (dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`check_tree_names: not a directory: ${dir}`);
    process.exit(2);
  }
  base = resolve(dir);
  files = walk(base);
} else {
  base = resolve(import.meta.dir, "..");
  const listed = spawnSync("git", ["-C", base, "ls-files", "-z"], { encoding: "utf8" });
  if (listed.status !== 0) {
    console.error(`check_tree_names: git ls-files failed: ${listed.stderr.trim()}`);
    process.exit(2);
  }
  files = listed.stdout.split("\0").filter(Boolean);
}

if (files.length === 0) {
  console.error(`check_tree_names: no files to scan under ${relative(process.cwd(), base) || "."}`);
  process.exit(2);
}

const hits = new Set<string>();
for (const path of files) {
  if (ALLOW.has(path)) continue;
  const full = join(base, path);
  // A tracked file deleted in the working tree has nothing left to leak.
  if (!existsSync(full) || !statSync(full).isFile()) continue;
  const bytes = readFileSync(full);
  // Like grep -I: a NUL in the first 8 KiB marks a binary file.
  if (bytes.subarray(0, 8192).includes(0)) continue;
  const text = bytes.toString("utf8");
  const found = matcher.hits(text);
  if (found.length === 0) continue;
  // Line number of each window's first character.
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  for (const { at } of found) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    hits.add(`${path}:${lo + 1}`);
  }
}

if (hits.size > 0) {
  console.error("check_tree_names: personal identity found in tracked content:");
  for (const hit of [...hits].sort()) console.error(hit);
  process.exit(1);
}
