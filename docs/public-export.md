# Public repository

This GitHub repository is the public Exocortex tree. It is a
**fresh-repository export**, not a mirror of private development
history: the first commit is a single root authored as the project
identity. Later public pull requests sit on top of that root.

The scripts that build the export live only in the private
development home and are **not shipped here**. There is no
`scripts/public_release/` in this tree.

## What that means for contributors

- History before the public root is not here. Private commit SHAs,
  internal task branches, and vault paths from that home will not
  resolve.
- CI identity gates (`docs/ci.md`) refuse personal names, handles,
  and most Gmail addresses in commit metadata and file contents.
  Matching is by SHA-256 digest so this repository does not store
  the identifiers as text.
- Secret scanning is checksum-pinned Gitleaks 8.30.1. A
  checkout-defined `.gitleaksignore` is refused.
- Credential filenames (`.env`, `*.pem`, `credentials.json`, …)
  are gitignored. Keep templates as `.env.example` /
  `.json.example`. Use `.crt` or `.pub` for public material that
  must be tracked — `.gitignore` cannot tell public from private
  bytes in a `.pem`.

Setup and tests: [`CONTRIBUTING.md`](../CONTRIBUTING.md). CI is the GitHub
Actions `build` job, with a Cloud Build fallback: [`docs/ci.md`](ci.md).
