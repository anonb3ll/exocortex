// Fail if commits in a base..head range use a personal identity.
// Entry point and full rules: scripts/check_commit_identity.sh.
//
//   bun scripts/check_commit_identity.ts --range BASE..HEAD [--repo DIR] [--digests FILE]
//   bun scripts/check_commit_identity.ts --file PATH [--digests FILE]
//
// Identifiers are matched by digest (scripts/identity-match.ts). A hit prints
// "<sha> <field>", never the name or the address.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadDigests, Matcher } from "./identity-match";

const USAGE =
  "usage: check_commit_identity.sh --range BASE..HEAD [--repo DIR] | --file PATH  [--digests FILE]";

let repo = resolve(import.meta.dir, "..");
let range = "";
let file = "";
let digestsPath = "";
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const value = args[i + 1];
  if (value === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  switch (args[i]) {
    case "--repo":
      repo = value;
      break;
    case "--range":
      range = value;
      break;
    case "--file":
      file = value;
      break;
    case "--digests":
      digestsPath = value;
      break;
    default:
      console.error(USAGE);
      process.exit(2);
  }
}
if (range && file) {
  console.error("pass only one of --range or --file");
  process.exit(2);
}
if (!range && !file) {
  console.error("pass --range BASE..HEAD or --file PATH");
  process.exit(2);
}

let matcher: Matcher;
try {
  matcher = new Matcher(loadDigests(digestsPath || undefined));
} catch (err) {
  console.error(`check_commit_identity: ${(err as Error).message}`);
  process.exit(2);
}

type Kind = "name" | "email" | "email-trailer";

function isAllowedEmail(value: string): boolean {
  const v = value.toLowerCase();
  return v === "noreply@github.com" || v.endsWith("@users.noreply.github.com");
}

function isAllowedName(value: string): boolean {
  const v = value.toLowerCase();
  return v === "web-flow" || v.includes("[bot]");
}

// The operator's own Gmail address: the handle exactly, at gmail.com.
function isOperatorEmail(value: string): boolean {
  const v = value.toLowerCase();
  const at = v.lastIndexOf("@");
  return at > 0 && v.slice(at + 1) === "gmail.com" && matcher.isExactly(v.slice(0, at), "handle");
}

/** True when the value must fail the check. */
function forbidden(kind: Kind, value: string): boolean {
  const emailKind = kind !== "name";
  // The operator's own address is acceptable in commit METADATA (ruling of
  // 2026-11-27): GitHub authors a merge commit with it. Not in a
  // Co-authored-by trailer, though: a merge never adds one, so a trailer
  // claiming that identity is a fabricated co-author, not a landing artifact.
  if (kind === "email" && isOperatorEmail(value)) return false;
  if (emailKind ? isAllowedEmail(value) : isAllowedName(value)) return false;
  const roles = matcher.roles(value);
  // The full name (both halves), or the handle anywhere.
  if (roles.has("first") && roles.has("surname")) return true;
  if (roles.has("handle")) return true;
  return emailKind && value.toLowerCase().endsWith("@gmail.com");
}

const hits = new Set<string>();

function checkValue(sha: string, field: string, kind: Kind, value: string) {
  if (value && forbidden(kind, value)) hits.add(`${sha} ${field}`);
}

const TRAILER = /^[Cc]o-[Aa]uthored-[Bb]y:/;

function checkTrailer(sha: string, line: string) {
  if (!TRAILER.test(line)) return;
  const rest = line.slice(line.indexOf(":") + 1).replace(/^\s+/, "");
  let name = rest;
  let email = "";
  const lt = rest.indexOf("<");
  if (lt >= 0 && rest.indexOf(">", lt) >= 0) {
    const afterLast = rest.slice(rest.lastIndexOf("<") + 1);
    email = afterLast.split(">")[0].replace(/\s+$/, "");
    name = rest.slice(0, lt).replace(/\s+$/, "");
  }
  if (forbidden("name", name) || (email && forbidden("email-trailer", email))) {
    hits.add(`${sha} co-authored-by`);
  }
}

function inspectRecord(record: string) {
  const lines = record.split("\n");
  const [sha = "", an = "", ae = "", cn = "", ce = ""] = lines;
  if (!sha) return;
  checkValue(sha, "author-name", "name", an);
  checkValue(sha, "author-email", "email", ae);
  checkValue(sha, "committer-name", "name", cn);
  checkValue(sha, "committer-email", "email", ce);
  for (const line of lines.slice(5)) checkTrailer(sha, line);
}

let stream: string;
if (range) {
  const log = spawnSync(
    "git",
    ["-C", repo, "log", "-z", "--format=%H%n%an%n%ae%n%cn%n%ce%n%b", range],
    { encoding: "utf8", maxBuffer: 1 << 28 },
  );
  if (log.status !== 0) {
    console.error(log.stderr.trim() || "git log failed");
    process.exit(2);
  }
  stream = log.stdout;
} else {
  stream = readFileSync(file, "utf8");
}

for (const record of stream.split("\0")) {
  // git log -z may start the next record with the newline that ended a body.
  const trimmed = record.replace(/^\n+/, "");
  if (trimmed) inspectRecord(trimmed);
}

if (hits.size > 0) {
  console.log([...hits].sort().join("\n"));
  process.exit(1);
}
