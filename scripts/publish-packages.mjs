// Publishes every public workspace package from its built `dist` folder with the npm CLI.
//
// Used by .github/workflows/release.yml. The npm CLI (>= 11.5.1) authenticates with npm trusted
// publishing (OIDC) when run in GitHub Actions with `id-token: write`, and attaches provenance
// automatically, so no NPM_TOKEN is needed.
//
// Run `yarn build && yarn copy-files-to-dist` first.
//
// Usage: node scripts/publish-packages.mjs --tag <dist-tag> [--dry-run] [--registry <url>]
//
// Packages are published in dependency order. A package whose version is already on the registry
// is skipped, so a failed run can be re-run and picks up where it stopped.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const argValue = (name) => {
  const index = args.indexOf(name);
  const value = index === -1 ? undefined : args[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
};

const tag = argValue('--tag');
const registry = argValue('--registry');
const dryRun = args.includes('--dry-run');

if (!tag) {
  console.error('Missing --tag <dist-tag>');
  process.exit(1);
}

const run = (cmd, cmdArgs, options = {}) => execFileSync(cmd, cmdArgs, { encoding: 'utf8', ...options });
const registryArgs = registry ? ['--registry', registry] : [];

const packages = JSON.parse(run('npx', ['lerna', 'ls', '--json', '--toposort', '--loglevel', 'silent']));

const versions = new Set(packages.map((pkg) => pkg.version));
if (versions.size !== 1) {
  console.error(`Expected one version across all packages (fixed mode), found: ${[...versions].join(', ')}`);
  process.exit(1);
}

const [version] = versions;
const isPrerelease = version.includes('-');
if (isPrerelease && tag === 'latest') {
  console.error(`Refusing to publish prerelease ${version} under the "latest" dist-tag`);
  process.exit(1);
}
if (!isPrerelease && tag !== 'latest') {
  console.error(`Refusing to publish stable ${version} under the "${tag}" dist-tag`);
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns { gitHead } for a version on the registry, or null when it is not there (E404).
// Other failures (network, 5xx) are thrown: reading them as "not published" would make a re-run
// try to publish over an existing version.
const viewPublished = (name) => {
  try {
    const output = run('npm', ['view', `${name}@${version}`, 'gitHead', 'version', '--json', ...registryArgs], {
      stdio: 'pipe',
    }).trim();
    if (!output) return null;
    const info = JSON.parse(output);
    // npm prints a bare version string, not an object, when the version has no gitHead
    if (typeof info === 'string') return info === version ? { gitHead: undefined } : null;
    return info.version === version ? { gitHead: info.gitHead } : null;
  } catch (error) {
    if (`${error.stderr}${error.stdout}`.includes('E404')) return null;
    throw error;
  }
};

// A version already on npm counts as done only if it was built from the commit being released
// (copy-files-to-dist records it as gitHead). Otherwise the release would mix packages from two
// commits, e.g. when a new run is started after main moved on instead of re-running the old one.
const checkSameCommit = (name, published, expectedGitHead) => {
  if (!expectedGitHead || !published.gitHead) {
    const message = `cannot tell which commit ${name}@${version} was published from (gitHead missing ${
      expectedGitHead ? 'on npm' : 'for HEAD: is git available?'
    })`;
    if (dryRun) {
      console.warn(`  warning: ${message}`);
      return;
    }
    console.error(`${name}@${version} is already on npm, but ${message}. Bump the version to release.`);
    fail('commit-mismatch');
  }
  if (published.gitHead !== expectedGitHead) {
    console.error(
      `${name}@${version} is already on npm, published from ${published.gitHead}, but this build is ${expectedGitHead}.\n` +
        'Re-run the original workflow run (Re-run failed jobs), or bump the version.',
    );
    fail('commit-mismatch');
  }
};

const publish = (distDir) =>
  spawnSync(
    'npm',
    ['publish', distDir, '--access', 'public', '--tag', tag, ...registryArgs, ...(dryRun ? ['--dry-run'] : [])],
    { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] },
  );

console.log(`Publishing ${packages.length} packages at ${version} with dist-tag "${tag}"${dryRun ? ' (dry run)' : ''}`);

const published = [];
const skipped = [];

// Progress for the workflow summary. Written after every package (later values win), so it is
// accurate even if the job is cancelled or times out partway through.
const report = (failure = '') => {
  if (!process.env.GITHUB_OUTPUT) return;
  // on-npm: everything of this version now on npm from this commit, including earlier attempts
  const onNpm = dryRun ? [] : [...skipped, ...published];
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `version=${version}\npublished=${dryRun ? 0 : published.length}\n` +
      `on-npm=${onNpm.length}\non-npm-names=${onNpm.join(' ')}\nfailure=${failure}\n`,
  );
};

const fail = (reason) => {
  report(reason);
  process.exit(1);
};

report();

// Check every package before publishing any, so a broken build can't leave a half-published
// version behind.
const head = (() => {
  try {
    return run('git', ['rev-parse', 'HEAD'], { stdio: 'pipe' }).trim();
  } catch {
    return undefined;
  }
})();

// Check what is already on npm for every package before publishing any: a version already
// published from another commit must stop the run before this commit adds packages to it.
// Packages found here (from an earlier attempt at this commit) count as on npm in the report,
// even if a later check fails.
const existingByName = new Map();
for (const pkg of packages) {
  const existing = viewPublished(pkg.name);
  if (existing) {
    checkSameCommit(pkg.name, existing, head);
    skipped.push(pkg.name);
  }
  existingByName.set(pkg.name, existing);
}
report();

const dists = packages.map((pkg) => {
  const distDir = path.join(pkg.location, 'dist');
  const distPkgPath = path.join(distDir, 'package.json');

  if (!fs.existsSync(distPkgPath)) {
    console.error(`${pkg.name}: ${distPkgPath} is missing, run "yarn build && yarn copy-files-to-dist" first`);
    fail('preflight');
  }

  const distPkg = JSON.parse(fs.readFileSync(distPkgPath, 'utf8'));
  if (distPkg.version !== version) {
    console.error(`${pkg.name}: dist/package.json has version ${distPkg.version}, expected ${version}`);
    fail('preflight');
  }
  // Without the right gitHead a published version can't be tagged or safely resumed later
  if (!dryRun && (!head || distPkg.gitHead !== head)) {
    console.error(
      `${pkg.name}: dist/package.json has gitHead ${distPkg.gitHead ?? '(none)'}, but HEAD is ${head ?? '(unknown)'}. ` +
        'Re-run "yarn copy-files-to-dist" on this commit.',
    );
    fail('preflight');
  }

  return { pkg, distDir, distPkg };
});

for (const { pkg, distDir } of dists) {
  if (existingByName.get(pkg.name)) {
    console.log(`- ${pkg.name}@${version} is already published, skipping`);
    continue;
  }

  console.log(`- ${dryRun ? 'would publish' : 'publishing'} ${pkg.name}@${version}`);
  const result = publish(distDir);
  process.stderr.write(result.stderr ?? '');

  if (result.status !== 0) {
    // The registry can lag behind a publish made moments ago (e.g. a quick re-run), so
    // `npm view` said 404 but the version exists. Treat it as already published once the
    // registry shows it, from the same commit.
    if (/previously published|cannot publish over/i.test(result.stderr ?? '')) {
      let info = null;
      for (let attempt = 0; attempt < 6 && !info; attempt++) {
        await sleep(10_000);
        info = viewPublished(pkg.name);
      }
      if (info) {
        checkSameCommit(pkg.name, info, head);
        console.log(`  ${pkg.name}@${version} was already published, skipping`);
        skipped.push(pkg.name);
        report();
        continue;
      }
    }
    console.error(`${pkg.name}: npm publish failed (exit ${result.status ?? result.signal})`);
    fail('publish-failed');
  }

  published.push(pkg.name);
  report();
}

console.log(
  `\nDone: ${published.length} ${dryRun ? 'would be published (dry run)' : 'published'}, ` +
    `${skipped.length} already on the registry.`,
);
