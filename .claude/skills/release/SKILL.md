---
name: release
description: Release dedot to npm end to end through the repo's GitHub Actions pipeline - bump the version with the "Prepare release" workflow, merge the release PR, dry-run and run the "Release" workflow (npm trusted publishing), then verify npm, the git tag, the GitHub release and a clean install. Also publishes `next` snapshots of a branch. Use this whenever someone wants to release, publish, ship or cut a new dedot version (patch/minor/major, an rc/beta prerelease, or a specific version like 1.5.0), publish a snapshot/canary/next build, check whether a release went out correctly, or recover a release run that failed halfway - even if they don't say "skill" or name the workflows.
---

# Releasing dedot

All public packages in `packages/*` (dedot and `@dedot/*`) are released together at one
version. Publishing happens only in GitHub Actions, with npm trusted publishing (no npm token),
so this skill drives the workflows with `gh` and checks the results; it never runs
`npm publish` itself. `RELEASING.md` at the repo root is the human guide and has the full
background; read it if something here is unclear.

The pipeline:

1. **Prepare release** (`.github/workflows/release-prepare.yml`) bumps every package on a
   `release/vX.Y.Z` branch and opens a `chore(release): vX.Y.Z` PR. It cannot publish.
2. The PR is merged into `main` (main is protected: 1 review, maintainers can bypass).
3. **Release** (`.github/workflows/release.yml`, mode `release`, on `main`) builds, tests,
   publishes to npm, then tags `vX.Y.Z` and creates the GitHub release. Its `dry-run` option
   simulates the publish.

Helper scripts live in `.claude/skills/release/scripts/` (run them from the repo root):

| Script | What it does |
|---|---|
| `preflight.sh` | Read-only: version on main, last tag, changes since then, suggested bump, open release PRs, unfinished runs. Exit 1 = blocked |
| `dispatch.sh <workflow> <ref> [-f k=v...]` | Starts a workflow run and prints its run ID |
| `wait-run.sh <run-id> [minutes]` | Waits and prints each step. Exit 0 ok, 1 failed (prints the failed log), 3 waiting for environment approval, 4 timeout |
| `verify-release.sh <version> [--snapshot]` | All packages on npm from one commit, dist-tag, provenance, tag and GitHub release |
| `smoke-test.sh <version>` | Installs dedot in a temp project; ESM, CommonJS (incl. subpaths) and CLI load |

Workflow runs take minutes. Wait with `wait-run.sh` (run it with a long Bash timeout, e.g.
10 minutes, and call it again if it times out) rather than sleeping or polling by hand.

## Why there are checkpoints

A published npm version can never be republished or reused, only deprecated, and merging puts
the version on `main` for everyone. So the flow stops three times and asks the user, showing
what is about to happen. Ask at each checkpoint even if the user said "go ahead and release"
at the start: they agreed to the plan, not yet to the specific version, diff and dry-run result
you are about to show them. If the user explicitly asks to skip a checkpoint (e.g. "merge it
yourself, don't ask"), that's their call; never skip the publish checkpoint (C3) unless they
say so for that release.

## Stable or prerelease release

Arguments the user may give: a bump (`patch`, `minor`, `major`, `prepatch`, `preminor`,
`premajor`, `prerelease`), an exact version (`1.5.0`, `2.0.0-rc.0`), an optional preid
(`rc`, `beta`), and "dry run only".

### 1. Preflight

Run `.claude/skills/release/scripts/preflight.sh`. If it is blocked (open release PR,
unfinished run, gh not logged in), report why and stop. If it warns that the current version
was bumped but never released, the right move is usually to run step 5 for that version, not
to bump again; ask.

If there are no changes since the last tag, there is nothing to release: say so (with the last
release and its date), and stop. The user may be thinking of work that isn't merged yet; offer a
snapshot of that branch instead. Likewise, check what the user says ("we merged X") against the
change list rather than taking it as given.

Any question that comes up before C1 (which version to use, nothing to release, a blocked
preflight) is fine to ask; the checkpoints are the minimum, not the only time to talk.

Work out the target version:
- Bump given: compute it from the current version (`node -p` with semver resolved through lerna:
  `require(require.resolve('semver', { paths: [require.resolve('lerna')] })).inc(cur, bump, preid)`).
- Nothing given: use the suggested bump. Conventional-commit prefixes drive it: `feat` → minor,
  `!`/`BREAKING CHANGE` → major, otherwise patch. Also skim the subjects yourself: a "fix" that
  changes public behaviour may deserve more than a patch, and pure CI/docs/deps changes may not
  be worth a release at all.
- Prereleases: `preminor`/`premajor`/`prepatch` need a preid (`rc`, `beta`); `prerelease` on an
  existing prerelease keeps its preid when none is given. They publish to the preid's dist-tag
  (`1.5.0-rc.0` → `rc`), not `latest`. Finish an rc cycle with the plain bump (`minor` on
  `1.5.0-rc.2` gives `1.5.0`) or `custom` `1.5.0`.

**Checkpoint C1 - version.** Show: current → new version, dist-tag it will go to, and the list
of changes. Ask the user to confirm.

### 2. Open the release PR

```bash
RUN=$(.claude/skills/release/scripts/dispatch.sh release-prepare.yml main -f bump=<bump> [-f preid=<id>])
# exact version instead: -f bump=custom -f version=<x.y.z>
.claude/skills/release/scripts/wait-run.sh "$RUN"
```

On failure, read the printed log; the workflow's own `::error::` lines say what is wrong (version
not greater than current, tag or npm version already exists, missing preid, "Allow GitHub
Actions to create and approve pull requests" disabled in repo/org settings). Re-running is safe:
it reuses the branch and PR.

Then find the PR and its tests:

```bash
gh pr list --head release/v<version> --json number,url,files -q '.[0]'
gh run list --workflow run-tests.yml --branch release/v<version> --event workflow_dispatch -L 1 --json databaseId -q '.[0].databaseId'
```

Wait for that **Run tests** run with `wait-run.sh`. That dispatched run is the one that counts.
The PR will also show failed `pull_request` checks with no jobs: PRs opened by
`github-actions[bot]` get runs that GitHub refuses to start. They are noise; don't report them
as test failures.

**Checkpoint C2 - merge.** Show the PR link, the files it changes (expected: `lerna.json`, each
public `package.json`, `yarn.lock` - anything else is a red flag), and the test result. Ask to
merge. Then:

```bash
gh pr merge <number> --squash --admin --delete-branch --subject "chore(release): v<version> (#<number>)"
```

`--admin` bypasses the required review; it works only for maintainers on the bypass list. If it
is refused, ask the user to approve or merge the PR themselves and continue once it is merged.

### 3. Dry run

The Release workflow publishes whatever `main` is when it runs, and tags that commit. Check that
the tip of `main` is the release commit, so nothing merged after it ships unreviewed in this
version:

```bash
gh api repos/{owner}/{repo}/commits/main -q '.sha[0:8] + " " + (.commit.message | split("\n")[0])'
```

If it isn't `chore(release): v<version>`, tell the user which commits came after it and ask
before going on. Run the same check again right before step 5.

```bash
RUN=$(.claude/skills/release/scripts/dispatch.sh release.yml main -f mode=release -f dry-run=true)
.claude/skills/release/scripts/wait-run.sh "$RUN"
```

Expect "N would be published (dry run), 0 already on the registry" in the publish step and the
tag step skipped. (`gh run view <id> --log | grep -E "would publish|Done:"` shows them.)

If `wait-run.sh` exits 3, the `npm-release` environment requires a reviewer. Tell the user and
let them approve in the run page, or approve it for them only if they say so:

```bash
ENV_ID=$(gh api repos/{owner}/{repo}/environments/npm-release -q .id)
gh api -X POST repos/{owner}/{repo}/actions/runs/<run-id>/pending_deployments \
  -F "environment_ids[]=$ENV_ID" -f state=approved -f comment="<why>"
```

If the user only wanted a dry run, stop here and report.

### 4. Checkpoint C3 - publish

Re-check the tip of `main` (step 3). State plainly: this publishes N packages as `<version>` to `<dist-tag>` on npm, which cannot be
undone (only deprecated), then tags `v<version>` and creates the GitHub release. Ask for an
explicit go.

### 5. Release

```bash
RUN=$(.claude/skills/release/scripts/dispatch.sh release.yml main -f mode=release -f dry-run=false)
.claude/skills/release/scripts/wait-run.sh "$RUN"
```

If it fails, see "When a run fails" below before doing anything else.

### 6. Verify

Run these from a checkout of `main` that includes the release commit (`git pull`), since the
package list comes from the local `lerna ls`.

```bash
.claude/skills/release/scripts/verify-release.sh <version>
.claude/skills/release/scripts/smoke-test.sh <version>
```

`verify-release.sh` already retries for a few minutes, because npm's registry can take a minute
or two to show a just-published version. If a package is still missing after that, look at the
run's publish log for a `+ <pkg>@<version>` line before calling it a failure.

### 7. Report

Keep it short:
- the version and dist-tag, and how many packages are on npm from which commit
- links: the GitHub release, the Release run, the release PR
- verification and smoke test results, including anything that needed a retry
- anything unusual you saw, and follow-ups (e.g. an announcement draft from the release notes if
  the user wants one)

## When a run fails

Read the failed log `wait-run.sh` printed and the run summary (`gh run view <id>` shows the
summary's headline). Match it here; don't improvise a fix that bumps the version, edits tags or
touches npm directly.

| Symptom | Meaning | What to do |
|---|---|---|
| `ENEEDAUTH`, `E404` on `PUT`, or "not authorized" at **any** package's `npm publish` | npm rejected the run's credentials for that package: its trusted publisher is missing, doesn't match `dedotdev/dedot` + `release.yml` + the environment, or expired (a new one expires if it hasn't published within 2 days) | User checks `npm trust list <pkg>` or npmjs.com → package → Settings → Trusted publishing, for that package and any not yet published; then **re-run failed jobs**. If earlier packages already went out, this is also the "partially published" case below: don't bump |
| Summary "⚠️ partially published" | Some packages are out, one failed | Fix the cause, then `gh run rerun <id> --failed`. Do **not** bump: the re-run skips what is already out |
| "already on npm, published from <sha>, but this build is <sha>" | Packages of this version came from another commit (e.g. a new run after main moved on) | Re-run the **original** run (`gh run rerun <original-id> --failed`); if that's impossible, the version needs a new bump - ask |
| "Tag vX already exists on <sha>" | This version was released before | Nothing to publish; bump with Prepare release |
| "Branch is not allowed to deploy to npm-release" | Run started from a branch other than main | Dispatch on `main` |
| Published, but the tag/GitHub release step failed | GitHub API problem after publishing | `gh run rerun <id> --failed`; publishing is skipped, only the tag is created |
| Unit tests fail | Real failure on main | Stop and report; nothing was published |

`gh run rerun <id> --failed` is the safe default for anything transient: every step is
idempotent (already-published versions are skipped only if they came from the same commit; the
tag is created only if missing). A re-run keeps the same run ID (GitHub adds an attempt to it),
so wait for it with `wait-run.sh <same id>`.

## Snapshot (`next`) of a branch

For testing unreleased work: publishes `<next patch>-next.<sha>.0` (or `1.5.0-rc.0.next.<sha>`
on a prerelease) to the `next` dist-tag, with internal dependencies pinned exactly. Nothing is
committed or tagged.

It needs a one-time setup that may not exist yet: a GitHub environment `npm-snapshot` with a
required reviewer, and a second trusted publisher per package with `--env npm-snapshot` (see
`RELEASING.md`). Check first with `gh api repos/{owner}/{repo}/environments/npm-snapshot`; if
it's missing, tell the user what to set up instead of running it.

Flow: confirm the branch and what will be published (checkpoint), then

```bash
RUN=$(.claude/skills/release/scripts/dispatch.sh release.yml <branch> -f mode=snapshot)
.claude/skills/release/scripts/wait-run.sh "$RUN"   # exits 3 at the npm-snapshot approval
```

Ask the user to approve the deployment (or approve it for them if they say so), wait again,
then read the published version from the run log (`Publishing N packages at <version>`) and run
`verify-release.sh <version> --snapshot`.

## Things that look wrong but aren't

- A dry run of a version that is already on npm fails with "published from a different commit".
  That's the safety check; a dry run only makes sense after a version bump was merged.
- npm prints `"repository.url" was normalized` warnings during publish. Harmless.
- Running the unit tests locally on Node 26 fails 7 metadata-cache tests (Node 26 has a built-in
  `localStorage`). CI uses other Node versions; don't treat that as a release blocker.
- The Release run may show `waiting` for a while: that's the environment approval, not a hang.

## Never

- Run `npm publish`, `npm unpublish`, `npm dist-tag`, or push tags yourself. Everything goes
  through the workflows so it stays on the checked, provenance-signed path. To withdraw a bad
  version, suggest `npm deprecate <pkg>@<version> "<reason>"` (the user runs it) and a fix release.
- Force-push, rewrite `main`, or delete tags of released versions.
- Use the old `yarn publish:next` / `yarn publish:pre` scripts; they bypass these checks.
- Pass `skip-tests` unless the user asks for it for this release.
