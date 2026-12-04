#!/usr/bin/env node
/**
 * Release dsh-turn-speed: bump the version, commit the source, then point the
 * plugin market index at that exact commit and commit the index.
 *
 * The two-step commit exists because the index entry must name a commit that
 * already contains the released source: the source commit comes first, and the
 * index commit follows by referring back to it.
 *
 * Usage:
 *   node scripts/release.mjs patch|minor|major|1.2.3 ["commit subject"]
 *
 * Requires a clean worktree and an origin remote. Pushes when `--push` is given.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const push = args.includes('--push');
const positional = args.filter((arg) => arg !== '--push');
const bump = positional[0] ?? 'patch';
const subject = positional[1] ?? '';

const git = (...rest) => execFileSync('git', rest, { cwd: root, encoding: 'utf8' }).trim();

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

if (git('status', '--porcelain') !== '') fail('worktree is dirty; commit or stash first');

const pkgPath = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const [major, minor, patch] = pkg.version.split('-')[0].split('.').map(Number);

let next;
if (/^\d+\.\d+\.\d+$/.test(bump)) next = bump;
else if (bump === 'major') next = `${major + 1}.0.0`;
else if (bump === 'minor') next = `${major}.${minor + 1}.0`;
else if (bump === 'patch') next = `${major}.${minor}.${patch + 1}`;
else fail(`unknown bump "${bump}" (use patch|minor|major|x.y.z)`);

if (next === pkg.version) fail(`version is already ${next}`);

pkg.version = next;
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

const indexPath = path.join(root, 'market', 'index.json');
const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
const entry = index.plugins.find((plugin) => plugin.name === pkg.name);
if (entry === undefined) fail(`market/index.json has no entry named ${pkg.name}`);

// 1. Commit the source that makes up this release.
git('add', '-A');
git('commit', '-q', '-m', subject === '' ? `${pkg.name} ${next}` : subject);
const sourceCommit = git('rev-parse', 'HEAD');

// 2. Publish that commit in the index, stamped with its own release time.
const publishedAt = Math.floor(Date.now() / 1000);
entry.versions = [
  {
    version: next,
    publishTimestamp: publishedAt,
    engines: { dsh: (pkg.engines && pkg.engines.dsh) || '*' },
    source: {
      type: 'git',
      url: git('remote', 'get-url', 'origin').replace(/^git\+/, '').replace(/\.git$/, '.git'),
      commit: sourceCommit,
    },
  },
  ...entry.versions,
];
index.plugins.sort((left, right) => left.name.localeCompare(right.name));
fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);

git('add', '-A');
git('commit', '-q', '-m', `market: publish ${pkg.name} ${next}`);
const indexCommit = git('rev-parse', 'HEAD');

if (push) {
  git('push');
  console.log(`pushed ${next} (source ${sourceCommit.slice(0, 8)}, index ${indexCommit.slice(0, 8)})`);
} else {
  console.log(`committed ${next} locally; run \`git push\` to publish`);
}
console.log(`source commit: ${sourceCommit}`);
console.log(`index commit : ${indexCommit}`);
console.log(`\nNext: reinstall the plugin to pick up ${next}:`);
console.log(`  pnpm add "github:${git('remote', 'get-url', 'origin').replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '')}#${sourceCommit}"`);