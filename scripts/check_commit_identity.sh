#!/usr/bin/env bash
# Fail if commits in a base..head range use a personal identity.
#
# Checks author name, author email, committer name, committer email, and
# every Co-authored-by trailer. A hit prints the SHA and the field name.
# It does not print the name or the address.
#
# Refused: the operator's full name (both halves) or handle anywhere in a name
# or address, and any Gmail address. The identifiers are matched by SHA-256
# digest (scripts/identity-match.ts), so this public repository holds neither
# them nor fragments of them.
#
# GitHub noreply addresses, the web-flow committer name, and [bot] accounts
# are allowed. anonb3ll@pm.me is allowed because it matches none of the rules.
# The operator's own address is also allowed, in commit metadata only
# (operator's ruling, 2026-11-27): GitHub authors a merge commit with it, so a
# landing that goes through a pull request must not be refused for that. A
# Co-authored-by trailer claiming it is still refused.
#
# Cloud Build uploads a git archive, which has no commits. scripts/cloud-ci.sh
# writes the same git-log stream to .ci/commit-identities and this script
# reads it with --file. --digests FILE swaps in a test digest set.
#
#   check_commit_identity.sh --range BASE..HEAD [--repo DIR] | --file PATH
set -euo pipefail
exec bun "$(cd "$(dirname "$0")" && pwd)/check_commit_identity.ts" "$@"
