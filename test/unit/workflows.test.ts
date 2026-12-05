/**
 * The shape of the CI, release and spec-drift workflows.
 *
 * Actions are pinned to a commit SHA with the tag in a trailing comment: a tag
 * can be moved to different code, a SHA cannot, and Dependabot moves SHA and
 * comment together. The release job refuses a tag that is not on main or does
 * not match package.json before it installs or publishes anything. Spec drift
 * runs the generator, the build and the tests in a job that holds no
 * credentials, and opens the PR from a second job that runs none of them.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '../..');
const DIR = resolve(ROOT, '.github/workflows');
const files = readdirSync(DIR).filter((f) => /\.ya?ml$/u.test(f));
const read = (f: string): string => readFileSync(resolve(DIR, f), 'utf8');

const usesLines = (src: string): string[] =>
  src
    .split('\n')
    .filter((l) => /^\s*(- )?uses:/u.test(l) && !/uses:\s*(\.\/|docker:\/\/)/u.test(l));
const PINNED = /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # \S+$/u;

/** The text of one job: from its header to the next job header or the end. */
function job(src: string, name: string): string {
  const start = src.indexOf(`\n  ${name}:\n`);
  expect(start, `no job named ${name}`).toBeGreaterThan(-1);
  const rest = src.slice(start + 1);
  const next = /\n {2}[\w-]+:\n/u.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
}

describe('workflows', () => {
  it.each(files)('%s pins every action to a commit SHA, with the ref in a comment', (f) => {
    const uses = usesLines(read(f));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l, l).toMatch(PINNED);
  });

  it.each(files)('%s declares top-level permissions', (f) => {
    expect(read(f)).toMatch(/^permissions:\n {2}contents: read\n/mu);
  });

  it.each(['ci.yml', 'mutation.yml'])('%s never asks for write access', (f) => {
    expect(read(f)).not.toMatch(/:\s*write\b/u);
  });

  it('Dependabot groups the action bumps into one PR', () => {
    const cfg = readFileSync(resolve(ROOT, '.github/dependabot.yml'), 'utf8');
    const actions = cfg.slice(cfg.indexOf('package-ecosystem: github-actions'));
    expect(actions).toMatch(/groups:\n\s+actions:\n\s+patterns:\n\s+- '\*'/u);
  });
});

describe('release.yml', () => {
  const release = read('release.yml');
  const at = (s: string): number => {
    const i = release.indexOf(s);
    expect(i, `release.yml does not contain: ${s}`).toBeGreaterThan(-1);
    return i;
  };

  it('checks the tagged commit is on main before installing or publishing', () => {
    const check = at('git merge-base --is-ancestor "$COMMIT" origin/main');
    expect(at('fetch-depth: 0')).toBeLessThan(check);
    expect(
      at("git fetch --no-tags origin '+refs/heads/main:refs/remotes/origin/main'"),
    ).toBeLessThan(check);
    expect(check).toBeLessThan(at('npm ci'));
    expect(check).toBeLessThan(at('npm publish'));
  });

  it('checks the tag against package.json before installing or publishing', () => {
    const check = at('if [ "$TAG" != "$PKG" ]; then');
    expect(at(`PKG=$(node -p "require('./package.json').version")`)).toBeLessThan(check);
    expect(check).toBeLessThan(at('npm ci'));
    expect(check).toBeLessThan(at('npm publish'));
  });
});

describe('spec-drift.yml', () => {
  const drift = read('spec-drift.yml');
  const regenerate = job(drift, 'regenerate');
  const openPr = job(drift, 'open-pr');

  it('keeps its triggers', () => {
    expect(drift).toMatch(
      /^on:\n {2}schedule:\n {4}- cron: '17 6 \* \* \*'\n {2}workflow_dispatch:\n/mu,
    );
  });

  it('runs the generator, build and tests with a read-only token and no secrets', () => {
    for (const cmd of ['npm ci', 'npm run regenerate', 'npm run build', 'npm run test:live']) {
      expect(regenerate).toContain(`run: ${cmd}`);
    }
    expect(regenerate).toMatch(/permissions:\n {6}contents: read\n {4}\S/u);
    expect(regenerate).not.toMatch(/secrets\./u);
    expect(regenerate).toMatch(/persist-credentials: false/u);
  });

  it('hands both generated files to the second job', () => {
    expect(regenerate).toMatch(
      /upload-artifact@\S+ # \S+\n[\s\S]*src\/_generated\/schema\.ts\n\s+src\/_generated\/dailyColumns\.ts\n\s+if-no-files-found: error/u,
    );
  });

  it('opens the PR from a job that runs no repository or dependency code', () => {
    expect(openPr).toMatch(/needs: regenerate/u);
    expect(openPr).toContain('private-key: ${{ secrets.DRIFT_APP_PRIVATE_KEY }}');
    expect(openPr).not.toMatch(/\b(npm|npx|node|tsx)\b/u);
    // The only shell in this job: the two-file copy, and the final red exit.
    const runs = openPr.split('\n').filter((l) => /^\s+run:/u.test(l));
    expect(runs).toHaveLength(2);
  });

  it('unpacks the artifact outside the checkout and copies only the two named files', () => {
    expect(openPr).toMatch(
      /download-artifact@\S+ # \S+\n[\s\S]*?path: \$\{\{ runner\.temp \}\}\/spec-drift-generated/u,
    );
    expect(openPr).toContain('for f in schema.ts dailyColumns.ts; do');
    expect(openPr).toContain('install -m 0644 "$GENERATED/$f" "src/_generated/$f"');
  });

  it('still reports the outcomes, raises the issues and goes red on a build failure', () => {
    expect(openPr).toContain('- build: ${{ needs.regenerate.outputs.build }}');
    expect(openPr).toContain("if: needs.regenerate.outputs.build == 'failure'");
    expect(openPr).toContain("if: needs.regenerate.outputs.smoke == 'failure'");
    expect(openPr).toContain('filename: .github/DRIFT_BUILD_FAILURE.md');
    expect(openPr).toContain('filename: .github/SMOKE_FAILURE.md');
    expect(openPr).toMatch(/exit 1\n$/u);
  });
});
