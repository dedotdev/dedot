# Releasing dedot

All public packages in `packages/*` are released together at one version (Lerna fixed mode).
GitHub Actions publishes them to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers)
(OIDC), so nobody needs an npm token and every version gets a
[provenance attestation](https://docs.npmjs.com/generating-provenance-statements).

With Claude Code, `/release` (the skill in `.claude/skills/release/`) runs the steps below for
you, stopping to confirm the version, the merge and the publish.

## Stable or prerelease version

1. **Actions → Prepare release → Run workflow** on `main`. Pick `patch` / `minor` / `major`,
   a `pre*` bump with a `preid` (e.g. `rc`; `prerelease` on an existing prerelease keeps its id
   when left empty), or `custom` with an exact version.
   It bumps every package, refreshes `yarn.lock` and opens a `chore(release): vX.Y.Z` PR.
2. Review and merge the PR.
3. **Actions → Release → Run workflow** on `main`, mode `release`. It builds, runs the unit tests,
   publishes every package (stable → `latest`, a prerelease → its preid, e.g. `1.5.0-rc.0` → `rc`),
   then creates the `vX.Y.Z` tag and a GitHub release with generated notes.

Tick `dry-run` to check a run first: it builds and runs `npm publish --dry-run`, without publishing
or tagging.

## Snapshot (`next`)

**Actions → Release → Run workflow** on any branch, mode `snapshot`, then approve the
`npm-snapshot` deployment. Publishes `<next patch>-next.<sha>.0` (or `1.5.0-rc.0.next.<sha>` when
the current version is a prerelease) under the `next` dist-tag (what
`yarn publish:next` did), with internal dependencies pinned exactly. Nothing is committed or
tagged.

## A run failed halfway

Use **Re-run failed jobs** on that run. Versions already on npm are skipped, and the tag and GitHub
release are created only if missing. A new run started after `main` moved on refuses to continue,
because the packages already on npm were built from the older commit; re-run the original run, or
bump the version. Only one run per mode can wait in the queue: dispatching again while one is
pending cancels the pending one. If a broken version made it out, publish a fix rather than unpublishing; use
`npm deprecate <pkg>@<version> "<reason>"` to warn users.

## One-time setup

1. **GitHub environments** (Settings → Environments → New environment). These are what actually
   protect publishing: npm trusts the workflow file name and environment, and anyone with write
   access can edit `release.yml` on a branch.
   - `npm-release`: under **Deployment branches and tags**, choose "Selected branches and tags" and
     add `main`. Optionally add required reviewers.
   - `npm-snapshot`: add **Required reviewers** (yourself), since snapshots can run from any branch.
     Tick "Prevent self-review" only if someone else should approve.

2. **npm trusted publishers.** Each package needs two, one per environment, naming this
   repository and the `release.yml` workflow. With npm >= 11.15 and 2FA enabled on your npm account:

   ```sh
   npm login
   for pkg in dedot @dedot/api @dedot/cli @dedot/codecs @dedot/codegen @dedot/contracts \
     @dedot/merkleized-metadata @dedot/providers @dedot/runtime-specs @dedot/shape \
     @dedot/smoldot @dedot/storage @dedot/types @dedot/utils; do
     for env in npm-release npm-snapshot; do
       npm trust github "$pkg" --repo dedotdev/dedot --file release.yml --env "$env" --allow-publish --yes
       sleep 2
     done
   done
   npm trust list dedot   # should list both
   ```

   The first call asks for a 2FA code; choose "skip 2FA for the next 5 minutes" so the loop does not
   ask again. If the CLI refuses a second configuration for a package, add it on npmjs.com under
   the package's **Settings → Trusted publishing** (up to 10 per package). A new trusted publisher
   expires if it has not published within 2 days, so run the first release (or a snapshot, for
   `npm-snapshot`) soon after.

3. **Let Actions open PRs**: Settings → Actions → General → Workflow permissions → tick
   "Allow GitHub Actions to create and approve pull requests".

4. **After the first successful release**, lock token publishing on each package (npmjs.com →
   package → Settings → Publishing access → "Require two-factor authentication and disallow tokens")
   and revoke old automation tokens. Trusted publishing keeps working.

## How it works

- `scripts/publish-packages.mjs` publishes each package's `dist/` with the npm CLI in dependency
  order. It checks every package's build first, skips versions already on the registry only if
  they were built from the same commit (`gitHead`), and refuses to publish a prerelease to
  `latest` or a stable version to any other tag.
- `scripts/copy-files-to-dist.js` writes the publishable `package.json` (with the current commit as
  `gitHead`), README and LICENSE into each `dist/`.
- The workflow uses Node 24 and upgrades npm to >= 11.5.1, the minimum for trusted publishing.
