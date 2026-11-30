// Matches the operator's personal identifiers by SHA-256 digest, so this public
// repository never holds them, or fragments of them, as text.
//
// A text is lowercased and reduced to its [a-z0-9] characters, joined across
// everything else (spaces, punctuation, quotes, line breaks). Every window of
// an identifier's length is hashed and compared. Joining first means a value
// split into pieces ('ab' 'cd', "ab" + "cd", ab cd, one piece per line) is
// still caught, as is one embedded in a longer word or an email local part.
//
// The digests come from the three identifiers in lowercase. The lengths are
// stored because the windows need them. Tests pass their own set built from
// neutral sample tokens with --digests; nothing here reconstructs the values.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type Role = "first" | "surname" | "handle";

export interface Digest {
  role: Role;
  sha256: string;
  length: number;
}

export const ROLES: readonly Role[] = ["first", "surname", "handle"];

export const PRODUCTION_DIGESTS: readonly Digest[] = [
  { role: "first", sha256: "502913bfdd49eab564282dff101e6d167321237eeec66eedb2a438ed80fdeaa0", length: 7 },
  { role: "surname", sha256: "a25be3d17f24e033661d6ac381238c9b5cfaff71d76445fd03a052e273136989", length: 7 },
  { role: "handle", sha256: "aa0165ead8d8e111bb0dfb56135ee11c107a6be7b9870c1a0bfdd446ae1d97f7", length: 7 },
];

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function validateDigests(value: unknown): Digest[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("digest set must be a non-empty array");
  }
  const seen = new Set<Role>();
  for (const entry of value) {
    const { role, sha256: hex, length } = (entry ?? {}) as Partial<Digest>;
    if (!role || !ROLES.includes(role)) throw new Error("digest role must be first, surname or handle");
    if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) throw new Error("digest must be 64 lowercase hex");
    if (!Number.isInteger(length) || (length as number) < 3) throw new Error("digest length must be an integer >= 3");
    seen.add(role);
  }
  for (const role of ROLES) {
    if (!seen.has(role)) throw new Error(`digest set has no ${role} entry`);
  }
  return value as Digest[];
}

export function loadDigests(path?: string): readonly Digest[] {
  if (!path) return PRODUCTION_DIGESTS;
  return validateDigests(JSON.parse(readFileSync(path, "utf8")));
}

/** Lowercase [a-z0-9] characters of `text`, each with the index it came from. */
export function compact(text: string): { chars: string; origin: number[] } {
  const lower = text.toLowerCase();
  let chars = "";
  const origin: number[] = [];
  for (let i = 0; i < lower.length; i++) {
    const c = lower.charCodeAt(i);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
      chars += lower[i];
      origin.push(i);
    }
  }
  return { chars, origin };
}

export interface Hit {
  role: Role;
  /** Index into the original text where the matching window starts. */
  at: number;
}

export class Matcher {
  private readonly byLength = new Map<number, Map<string, Role>>();

  constructor(digests: readonly Digest[]) {
    for (const d of digests) {
      let bucket = this.byLength.get(d.length);
      if (!bucket) this.byLength.set(d.length, (bucket = new Map()));
      bucket.set(d.sha256, d.role);
    }
  }

  /** Every window of `text` whose digest is in the set. */
  hits(text: string): Hit[] {
    const { chars, origin } = compact(text);
    const out: Hit[] = [];
    const cache = new Map<string, Role | null>();
    for (const [length, bucket] of this.byLength) {
      for (let i = 0; i + length <= chars.length; i++) {
        const window = chars.slice(i, i + length);
        let role = cache.get(window);
        if (role === undefined) {
          role = bucket.get(sha256(window)) ?? null;
          cache.set(window, role);
        }
        if (role) out.push({ role, at: origin[i] });
      }
      cache.clear();
    }
    return out;
  }

  roles(text: string): Set<Role> {
    return new Set(this.hits(text).map((h) => h.role));
  }

  /** True when `text`, lowercased, is exactly the identifier of `role`. */
  isExactly(text: string, role: Role): boolean {
    const lower = text.toLowerCase();
    return this.byLength.get(lower.length)?.get(sha256(lower)) === role;
  }
}

/** A digest set for tests, built from the sample tokens given. */
export function sampleDigests(first: string, surname: string, handle: string): Digest[] {
  const entry = (role: Role, value: string): Digest => ({ role, sha256: sha256(value), length: value.length });
  return [entry("first", first), entry("surname", surname), entry("handle", handle)];
}

// `bun scripts/identity-match.ts sample FIRST SURNAME HANDLE` prints a test
// digest set as JSON, for the shell suites' --digests.
if (import.meta.main) {
  const [command, first, surname, handle] = process.argv.slice(2);
  if (command !== "sample" || !first || !surname || !handle) {
    console.error("usage: identity-match.ts sample FIRST SURNAME HANDLE");
    process.exit(2);
  }
  console.log(JSON.stringify(sampleDigests(first, surname, handle)));
}
