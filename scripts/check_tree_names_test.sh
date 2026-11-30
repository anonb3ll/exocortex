#!/usr/bin/env bash
# Proves check_tree_names.sh. Every planted case runs against a test digest set
# built from neutral sample tokens (--digests), so the real identifiers never
# appear here, whole or in pieces.
#
# Covered: a planted identifier fails in any case, inside a longer word, an
# email local part or a home path, and when split into pieces ('ab' 'cd',
# "ab" + "cd", bare words, one piece per line); the finding names the file and
# line but never the text; a clean tree passes; untracked files are ignored and
# staged ones are not; --dir (Cloud Build) behaves the same and skips generated
# output; the real tree passes under the production set; and both CI entry
# points still run the sweep. Removing, neutering or unwiring the guard fails
# this suite.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fail() {
  printf 'check_tree_names_test: %s\n' "$1" >&2
  exit 1
}

for f in check_tree_names.sh check_tree_names.ts identity-match.ts; do
  [ -f "$root/scripts/$f" ] || fail "scripts/$f is missing"
done

first=zzsamplefirst
surname=zzsamplelast
handle=zzsamplehandle
digests=$work/digests.json
bun "$root/scripts/identity-match.ts" sample "$first" "$surname" "$handle" >"$digests"

new_repo() {
  local dir=$1
  git init -q "$dir"
  git -C "$dir" config user.name anonb3ll
  git -C "$dir" config user.email anonb3ll@pm.me
  git -C "$dir" config commit.gpgsign false
  mkdir -p "$dir/scripts" "$dir/tests"
  cp "$root/scripts/check_tree_names.sh" "$root/scripts/check_tree_names.ts" \
    "$root/scripts/identity-match.ts" "$dir/scripts/"
  printf 'const owner = "a person";\n' >"$dir/tests/clean.test.ts"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m base
}

run_guard() { # repo [args...] -> sets output, code
  local repo=$1
  shift
  set +e
  output=$(bash "$repo/scripts/check_tree_names.sh" --digests "$digests" "$@" 2>&1)
  code=$?
  set -e
}

accepts() {
  local label=$1
  shift
  run_guard "$@"
  [ "$code" -eq 0 ] || fail "$label was rejected: $output"
}

rejects() {
  local label=$1 expect=$2 secret=$3
  shift 3
  run_guard "$@"
  [ "$code" -eq 1 ] || fail "$label was not rejected (exit $code): $output"
  printf '%s\n' "$output" | grep -qF -- "$expect" || fail "$label did not name $expect: $output"
  if printf '%s\n' "$output" | grep -qiF -- "$secret"; then
    fail "$label printed the matched text"
  fi
}

plant() { # label line-number content...
  local label=$1 line=$2
  shift 2
  i=$((i + 1))
  repo=$work/planted-$i
  new_repo "$repo"
  printf '%s\n' "$@" >"$repo/tests/fixture.test.ts"
  git -C "$repo" add -A
  git -C "$repo" commit -q -m planted
  rejects "$label" "tests/fixture.test.ts:$line" zzsample "$repo"
}

# A clean tracked tree passes.
repo=$work/clean
new_repo "$repo"
accepts 'clean tree' "$repo"

i=0
plant 'first name' 2 'line one' 'Account owner: Zzsamplefirst.'
plant 'upper case' 1 'OWNER ZZSAMPLELAST'
plant 'handle in an email local part' 1 "contact: $handle+work@example.com"
plant 'inside a longer word' 1 "x${first}y"
plant 'home path' 1 "const home = \"/home/$first\";"
# Reassembled pieces: what the #2828 scripts did, now caught.
plant 'quoted pieces' 1 "printf '%s%s' 'zzsample' 'first'"
plant 'concatenated pieces' 1 'const v = "zzsample" + "last";'
plant 'bare words' 1 'printf %s%s zzsample handle'
plant 'pieces across lines' 1 'const v = "zzsam" +' '  "plefirst";'

# Untracked files are not the sweep's business in git mode (they are not
# published); tracked ones are, even when only staged.
repo=$work/untracked
new_repo "$repo"
printf '%s\n' "$first" >"$repo/scratch.txt"
accepts 'untracked file' "$repo"
git -C "$repo" add scratch.txt
rejects 'staged file' 'scratch.txt:1' zzsample "$repo"

# --dir mode (the git-archive upload) scans every file, skipping .ci/,
# node_modules/ and dist/ at the top level.
tree=$work/archive
mkdir -p "$tree/src" "$tree/.ci" "$tree/node_modules/pkg" "$tree/dist"
printf 'clean\n' >"$tree/src/a.ts"
printf '%s\n' "$first" >"$tree/.ci/commit-identities"
printf '%s\n' "$first" >"$tree/node_modules/pkg/index.js"
printf '%s\n' "$first" >"$tree/dist/out.js"
repo=$work/clean
accepts '--dir clean archive' "$repo" --dir "$tree"
printf 'x\n%s\n' "$surname" >"$tree/src/b.ts"
rejects '--dir planted' 'src/b.ts:2' zzsample "$repo" --dir "$tree"

# A malformed digest set is a usage error, not a silent pass.
printf '[]\n' >"$work/empty.json"
set +e
bash "$root/scripts/check_tree_names.sh" --digests "$work/empty.json" >/dev/null 2>&1
code=$?
set -e
[ "$code" -eq 2 ] || fail "an empty digest set exited $code, not 2"

# The real tree passes under the production set. This is the check CI depends
# on, and it is what keeps every identifier, whole or split, out of the repo,
# this suite and the guard's own sources included.
# Cloud Build runs this suite on a git archive, which has no index: there the
# real tree is swept with --dir, as ci-step.sh does.
real=()
if ! git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  real=(--dir "$root")
fi
set +e
output=$(bash "$root/scripts/check_tree_names.sh" ${real[@]+"${real[@]}"} 2>&1)
code=$?
set -e
[ "$code" -eq 0 ] || fail "the repository itself fails the sweep: $output"

# Every CI entry point runs the sweep and this suite. Unwiring either, or
# commenting the line out, fails here: comment lines are dropped first.
# Depot's workflow is a hand-kept copy of the Actions one, so it is checked
# by name too — otherwise unwiring Depot leaves this green while one of the
# three venues stops gating.
for ci in "$root/.github/workflows/ci.yml" "$root/.depot/workflows/ci.yml" "$root/deploy/cloudbuild/ci-step.sh"; do
  live=$(grep -v '^[[:space:]]*#' "$ci")
  printf '%s\n' "$live" | grep -Eq '(^|[[:space:]])bash scripts/check_tree_names\.sh' \
    || fail "$(basename "$ci") does not run the sweep"
  printf '%s\n' "$live" | grep -Eq '(^|[[:space:]])bash scripts/check_tree_names_test\.sh' \
    || fail "$(basename "$ci") does not run the sweep's suite"
done

printf 'check_tree_names_test: ok\n'
