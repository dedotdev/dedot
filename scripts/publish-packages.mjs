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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const argValue = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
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

const isPublished = (name) => {
  try {
    return run('npm', ['view', `${name}@${version}`, 'version', ...registryArgs], { stdio: 'pipe' }).trim() === version;
  } catch (error) {
    // E404: package or version not found. Anything else (network, 5xx) must not be read as
    // "not published", or a re-run would try to publish over an existing version.
    if (`${error.stderr}${error.stdout}`.includes('E404')) return false;
    throw error;
  }
};

console.log(`Publishing ${packages.length} packages at ${version} with dist-tag "${tag}"${dryRun ? ' (dry run)' : ''}`);

const published = [];
const skipped = [];

for (const pkg of packages) {
  const distDir = path.join(pkg.location, 'dist');
  const distPkgPath = path.join(distDir, 'package.json');

  if (!fs.existsSync(distPkgPath)) {
    console.error(`${pkg.name}: ${distPkgPath} is missing, run "yarn build && yarn copy-files-to-dist" first`);
    process.exit(1);
  }

  const distPkg = JSON.parse(fs.readFileSync(distPkgPath, 'utf8'));
  if (distPkg.version !== version) {
    console.error(`${pkg.name}: dist/package.json has version ${distPkg.version}, expected ${version}`);
    process.exit(1);
  }

  if (isPublished(pkg.name)) {
    console.log(`- ${pkg.name}@${version} is already published, skipping`);
    skipped.push(pkg.name);
    continue;
  }

  console.log(`- publishing ${pkg.name}@${version}`);
  run(
    'npm',
    ['publish', distDir, '--access', 'public', '--tag', tag, ...registryArgs, ...(dryRun ? ['--dry-run'] : [])],
    {
      stdio: 'inherit',
    },
  );
  published.push(pkg.name);
}

console.log(`\nDone: ${published.length} published, ${skipped.length} already on the registry.`);

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\npublished=${published.length}\n`);
}
