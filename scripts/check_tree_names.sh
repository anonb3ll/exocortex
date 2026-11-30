#!/usr/bin/env bash
# Fail if any tracked file contains one of the operator's personal identifiers
# (first name, surname, handle). check_commit_identity.sh covers commit
# metadata; this covers file content. Matching is by SHA-256 digest, so the
# repository holds neither the identifiers nor fragments of them; see
# scripts/identity-match.ts. A hit prints path:line only.
#
#   scripts/check_tree_names.sh                  # tracked files of this checkout
#   scripts/check_tree_names.sh --dir DIR        # every file under DIR (no git)
#   scripts/check_tree_names.sh --digests FILE   # a test digest set
#
# Cloud Build uploads a git archive, which has no index. There the step runs
# with --dir on the extracted tree, skipping .ci/, node_modules/ and dist/.
set -euo pipefail
exec bun "$(cd "$(dirname "$0")" && pwd)/check_tree_names.ts" "$@"
