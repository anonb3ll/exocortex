# CI

CI is GitHub Actions: `.github/workflows/ci.yml`, one `build` job on
`ubuntu-latest`, on every pull request and every push to `main`. It scans the
introduced commits for credentials, runs the commit-identity check,
`bun install`, Puppeteer's Chrome, `bun run build`, and the whole suite
including the real-browser (B\*) layer under `xvfb`.

The `build` check run is what the merge gate requires.

## What the Actions job does

Order matches `.github/workflows/ci.yml`:

1. `actions/checkout@v4` with `fetch-depth: 0` and
   `persist-credentials: false`.
2. `bash scripts/secret-scan.sh git "$HEAD_SHA" "$BASE_SHA"` — introduced
   commits only (`github.event.pull_request.base.sha` /
   `github.event.before`).
3. `oven-sh/setup-bun@v2` with `bun-version: latest` (needed before the
   identity gates; they run on bun).
4. Commit identity: `--range BASE..HEAD` on a pull request, `--range
   before..sha` on a push that is not the first, otherwise `--range
   $GITHUB_SHA`.
5. `bash scripts/check_commit_identity_test.sh`.
6. `bash scripts/check_tree_names.sh` — tracked files via `git ls-files`
   (no `--dir`).
7. `bash scripts/check_tree_names_test.sh`.
8. `bun install` — **not** `--frozen-lockfile`.
9. `bunx puppeteer browsers install chrome`.
10. `sudo apt-get update && sudo apt-get install -y xvfb`.
11. `bun run build`.
12. `EXOCORTEX_BROWSER_TESTS=1 EXOCORTEX_EMBEDDER_TESTS=1 xvfb-run -a bun run test`.

`.depot/workflows/ci.yml` is a hand-kept copy mapped to
`depot-ubuntu-latest`. It does **not** run, and it is not a drop-in of
the Actions job: it omits `persist-credentials: false` and the
secret-scan step.

## Actions vs Cloud Build fallback

| | GitHub Actions (merge gate) | Cloud Build (`scripts/cloud-ci.sh`) |
|---|---|---|
| Image | `ubuntu-latest` + `setup-bun@v2` (`bun-version: latest`) | `oven/bun:1-debian` |
| Install | `bun install` | `bun install --frozen-lockfile` |
| Identity | `git log` `--range` on the checkout | `--file .ci/commit-identities` (archive has no commits) |
| Tree sweep | `check_tree_names.sh` (`git ls-files`) | `--dir .` on the archive |
| Secret scan | introduced commits (`git HEAD BASE`) | complete source **before** submit, then `dir .` on the upload |
| Status | Actions `build` check run | `CI / build` commit status, **not** required to merge |
| When | every PR and every push to `main` | when Actions is unavailable |

## Why this changed

Until 2026-11-30 CI ran on Google Cloud Build through `scripts/cloud-ci.sh`,
because GitHub refused hosted jobs for this account and the Depot plan's minute
cap was reached, so pull requests showed no checks at all. Neither is true any
more: the repository is public, so standard Actions minutes cost nothing, and
the job runs green. Cloud Build was a second vendor running the same steps for
the same answer. Depot remains a file in the tree, not a running job — see
the copy caveat above.

## Fallback: Cloud Build

`scripts/cloud-ci.sh <pr|branch|sha>` still works, for when Actions is
unavailable. It posts `CI / build`, which the merge gate no longer requires: a
fallback run is evidence a reader can check, not something to satisfy. Say on
the pull request that you used it.

```bash
export EXOCORTEX_CI_GCP_PROJECT=<your-gcp-project>
scripts/cloud-ci.sh 69            # a pull request number
scripts/cloud-ci.sh my-branch     # a branch on origin
scripts/cloud-ci.sh 4ff431f       # a commit
```

A run takes about three minutes. The script prints the build id, a link to the
log, `PASS` or `FAIL`, and the month's usage so far.

### What a run does

1. Resolves the argument to a commit, scans its introduced history, then
   exports the exact commit with `git archive`. It scans the complete
   source upload for credentials before submitting it. Uncommitted changes
   are never built.
2. Submits it to Cloud Build with `deploy/cloudbuild/ci.yaml`, which runs
   `deploy/cloudbuild/ci-step.sh` in the `oven/bun:1-debian` image:
   `bash scripts/check_commit_identity.sh` using `.ci/commit-identities`
   (the archive has no commits, so
   `scripts/cloud-ci.sh` writes this file before submit). The file covers
   commits added by a PR or branch, the requested commit if it is already on
   main, or all commits reachable from the target before the first main push.
   `bash scripts/check_tree_names.sh --dir .` then sweeps the exported files
   for the operator's personal identifiers (file content, where the identity
   check covers commit metadata). The sweep covers every regular file; it
   skips a file with a NUL in its first 8 KiB, like `grep -I`, so a name
   embedded in an image or an archive in the tree is not seen by it, and
   `--dir` walks only directories and regular files, so a symlink is not
   followed. Both gates run on the image's bun and match
   by SHA-256 digest (`scripts/identity-match.ts`), so the repository holds
   neither the identifiers nor fragments of them. Then CI installs system
   packages (xvfb, unzip, Node, git, curl), runs the two gates' own suites
   (`bash scripts/check_commit_identity_test.sh` and
   `bash scripts/check_tree_names_test.sh`; they need the git that step
   just installed, because their cases build throwaway repositories), then
   secret-scans the exported source
   → `bun install --frozen-lockfile` →
   Puppeteer's Chrome and its libraries → `bun run build` →
   `EXOCORTEX_BROWSER_TESTS=1 EXOCORTEX_EMBEDDER_TESTS=1 xvfb-run -a bun run test`.
3. Posts `pending`, waits, then posts `success` or `failure` with a link to
   the build log. On failure it prints the last 60 lines of the log.

The build config, step script, and scanner come from the checkout you run
the script from. Run it from `main` or from the head you are testing.

The status is posted from your machine with your `gh` login. No GitHub
credential enters the build, and the build has no access to anything but the
source it was sent.

### Cost

The job uses Cloud Build's default pool with its default machine
(`e2-standard-2`), $0.006 per build-minute, and the first 2,500 build-minutes
each month are free per billing account. At about three minutes a run that is
roughly 800 free runs a month, and about $0.02 a run after that. Leave
`machineType` unset in `ci.yaml`: a larger machine is billed from the first
minute and the suite does not need it.

This was never the expensive part of the Cloud Build bill — a week of exocortex
runs measured 47 build-minutes, about $0.15. The retirement is about having one
CI vendor and one set of checks, not about this line item.

### When something goes wrong

| What you see | What to do |
|---|---|
| `a run for <sha> is already pending` | Another run is in progress, or its watcher died. Re-attach with `scripts/cloud-ci.sh --reconcile <build-id> <ref>`. To start over, set `EXOCORTEX_CI_FORCE=1`. |
| `still WORKING after 30 minutes` | The watcher gave up; the status stays pending. Re-attach with `--reconcile`. |
| `build <id> was made for ... not <sha>` | The build id belongs to a different commit. Nothing was posted. |
| `set EXOCORTEX_CI_GCP_PROJECT` | Export the project id. The script also accepts `UA_CI_GCP_PROJECT`. |
| `Secret scan found potential credentials` | Inspect the affected commit range privately with Gitleaks. CI suppresses scanner output. |
| `Secret scan refuses a source .gitleaksignore` | Remove the ignore file from the scan checkout. CI does not accept checkout-defined suppression. |
| `<sha> author-email` / `committer-name` / `co-authored-by` | Commit identity gate. Hits never print the name. Operator Gmail is allowed on author/committer only; trailers and any other Gmail fail. |
| `path:line` from the tree sweep, no matching text | A personal identifier (split or whole) is in that file. The allow list is empty. |
| `check_tree_names_test` / `check_commit_identity_test` fail | The gate source, CI wiring, or sample-digest cases changed. Suites ignore commented CI lines; they still fail if a gate is unwired. |

To run without posting a status, set `EXOCORTEX_CI_NO_STATUS=1`. The build is
still billed.

### Requirements

- `gcloud`, signed in to an account that may submit builds in the project
  (`roles/cloudbuild.builds.editor`), with the Cloud Build API enabled.
- `gh`, signed in with permission to write commit statuses on the repository.
- `git`, `tar`, `curl` and `python3` on the machine that runs the script.

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `EXOCORTEX_CI_GCP_PROJECT` | none (falls back to `UA_CI_GCP_PROJECT`) | Project that runs and pays for the builds. |
| `EXOCORTEX_CI_GCP_REGION` | `us-central1` | Cloud Build region. |
| `EXOCORTEX_CI_REPO` | this repository | `owner/name` the status is posted to. |
| `EXOCORTEX_CI_NO_STATUS` | unset | `1` runs the build and posts nothing. |
| `EXOCORTEX_CI_FORCE` | unset | `1` submits although a run for the commit is pending. |

## Identity and secret gates

Two gates run **before** `bun install`. Both use the image's bun; neither
needs dependencies. Identifiers are matched by SHA-256 digest
(`scripts/identity-match.ts`): the text is lowercased and reduced to
`[a-z0-9]`, then every window of an identifier's length is hashed. That
catches a value split across quotes, concatenation, or line breaks, and
one embedded in a longer word. Hits print `path:line` or
`<sha> <field>` only — never the matching text. The allow list is empty.

| Gate | Command | What it covers |
|---|---|---|
| Commit identity | `bash scripts/check_commit_identity.sh --range BASE..HEAD` | Author/committer name and email, and every `Co-authored-by` trailer |
| Tree names | `bash scripts/check_tree_names.sh` | Tracked file contents (`git ls-files`). `--dir .` walks a `git archive` tree instead, skipping `.git` / `.ci` / `node_modules` / `dist` at the **top level only** |
| Secret scan | `bash scripts/secret-scan.sh git HEAD [BASE]` | Checksum-pinned Gitleaks **8.30.1**. `dir DIRECTORY` scans an exported tree |

Commit-identity rules:

- The full name (both halves) or the handle anywhere in a name, address, or trailer fails, and so does any address at the Gmail domain.
- The operator's own address is allowed in **author and committer fields** so a GitHub merge commit can land. The same address in a `Co-authored-by` trailer is refused — a merge never adds one.
- GitHub noreply addresses, the `web-flow` committer name, and `[bot]` accounts are allowed.
- Cloud Build uploads a git archive (no commits). `scripts/cloud-ci.sh` writes the same `git log` stream to `.ci/commit-identities`; the step reads it with `--file`.

`--dir` skips a file with a NUL in its first 8 KiB (`grep -I` behaviour), so a name inside an image or archive is not seen, and it does not follow symlinks. The digest approach stops plain-text and code search; it is not a defence against reversing a short unsalted digest.

Each gate has a self-test (`scripts/check_commit_identity_test.sh`,
`scripts/check_tree_names_test.sh`). Those suites need `git` because
their cases build throwaway repositories (the Cloud Build fallback
installs it with `apt-get install git`). Behavioural cases use a **sample** digest set
(`zzsamplefirst` / `zzsamplelast` / `zzsamplehandle` via
`bun scripts/identity-match.ts sample …`), not the production set.

On the Cloud Build fallback the secret scan also runs on the complete
source bundle **before** submit, then again on the uploaded tree. Checkout-defined
`.gitleaksignore` is refused (Gitleaks would still load it). CI prints
a generic outcome; inspect a failing range privately.

Local check before you push:

```bash
bash scripts/check_commit_identity.sh --range origin/main..HEAD
bash scripts/check_tree_names.sh
bash scripts/check_commit_identity_test.sh
bash scripts/check_tree_names_test.sh
```
