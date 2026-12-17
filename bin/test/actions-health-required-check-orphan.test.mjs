// bin/test/actions-health-required-check-orphan.test.mjs — required-check-orphan: a status check a
// protected branch requires that no workflow can produce. gh api is stubbed by path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requiredCheckOrphans, actionsHealth, mergeRequiredChecks, assess } from '../actions-health.mjs';
import { producibleNames, requiredFromClassic, requiredFromRules, ACTIONS_APP_ID } from '../lib/required-checks.mjs';
import { scannedGit } from '../lib/git-env.mjs';

const SLUG = 'example-org/example-app';
const CI = `name: CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
  lint:
    name: Lint
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint
`;
const MATRIX = `on: pull_request
jobs:
  build:
    name: build \${{ matrix.os }} node \${{ matrix.node }}
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
        node: [20, 22]
    runs-on: \${{ matrix.os }}
    steps:
      - run: npm test
  unit:
    strategy:
      matrix:
        node: [20, 22]
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;

function repoWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'rco-'));
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, '.github', 'workflows', name), text);
  return dir;
}

const ok = (body) => ({ ok: true, status: 200, message: '', body });
const fail = (status, message) => ({ ok: false, status, message, body: { message, status: String(status) } });
const rulesWith = (...ctx) => [{ type: 'required_status_checks', ruleset_id: 1, parameters: { required_status_checks: ctx.map((c) => (typeof c === 'string' ? { context: c } : c)) } }];

/** A stub api: exact path → response; anything else 404s. */
const stub = (map) => (path) => map[path] || fail(404, 'Not Found');
const protectionStub = (rules, classic = fail(404, 'Branch not protected')) => stub({
  [`repos/${SLUG}/rules/branches/main`]: rules,
  [`repos/${SLUG}/branches/main/protection/required_status_checks`]: classic,
});

test('a required check a workflow produces stays quiet', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api: protectionStub(ok(rulesWith('test', 'Lint'))) });
    assert.equal(r.unmeasured, undefined);
    assert.deepEqual(r.findings, []);
    assert.equal(r.summary.branches[0].required, 2);
    assert.equal(r.summary.branches[0].produced, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a required check no workflow produces flags, keyed on branch and check name', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api: protectionStub(ok(rulesWith('test', 'e2e'))) });
    assert.equal(r.findings.length, 1);
    const f = r.findings[0];
    assert.equal(f.rule, 'required-check-orphan');
    assert.equal(f.sev, 'med');
    assert.equal(f.cwe, 'CWE-693');
    assert.equal(f.branch, 'main');
    assert.equal(f.check, 'e2e');
    assert.equal(f.path, 'branch-protection/main:e2e');
    assert.match(f.detail, /main requires the status check "e2e" \(a ruleset\)/);
    assert.ok(!/line/i.test(Object.keys(f).join(',')), 'identity never carries a line');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('matrix-expanded names are produced, both in a templated name and in the default name', () => {
  const dir = repoWith({ 'matrix.yml': MATRIX });
  try {
    const api = protectionStub(ok(rulesWith('build windows-latest node 22', 'unit (20)')));
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api });
    assert.deepEqual(r.findings, []);
    assert.equal(r.summary.branches[0].produced, 2, 'produced by name, not merely covered by an unresolved prefix');
    assert.equal(r.summary.unresolvedJobs, undefined);
    const names = producibleNames([{ path: '.github/workflows/matrix.yml', text: MATRIX }]).names.map((n) => n.name);
    assert.deepEqual(names, ['build ubuntu-latest node 20', 'build ubuntu-latest node 22', 'build windows-latest node 20', 'build windows-latest node 22', 'unit (20)', 'unit (22)']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mutation: renaming the job that produced a required check makes it flag', () => {
  const quiet = repoWith({ 'ci.yml': CI });
  const renamed = repoWith({ 'ci.yml': CI.replace('name: Lint', 'name: Lint and format') });
  try {
    const api = protectionStub(ok(rulesWith('Lint')));
    assert.equal(requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: quiet, api }).findings.length, 0);
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: renamed, api });
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].check, 'Lint');
  } finally { rmSync(quiet, { recursive: true, force: true }); rmSync(renamed, { recursive: true, force: true }); }
});

test('403 on both endpoints is unmeasured with the reason, never clean', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const api = protectionStub(fail(403, 'Resource not accessible by integration'), fail(403, 'Upgrade to GitHub Pro or make this repository public to enable this feature.'));
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api });
    assert.equal(r.findings, undefined);
    assert.match(r.unmeasured, /no required-check source could be read/);
    assert.match(r.unmeasured, /403/);
    assert.equal(r.summary.branches[0].measured, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('404 on both endpoints is unmeasured too; a classic "not protected" alone confirms nothing about rulesets', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api: protectionStub(fail(404, 'Not Found')) });
    assert.ok(r.unmeasured);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('classic protection alone is read when rulesets are unreadable', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const api = protectionStub(fail(403, 'Forbidden'), ok({ contexts: ['test', 'deploy'], checks: [{ context: 'test', app_id: ACTIONS_APP_ID }, { context: 'deploy', app_id: null }] }));
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api });
    assert.deepEqual(r.findings.map((f) => f.check), ['deploy']);
    assert.equal(r.findings[0].source, 'classic');
    assert.ok(r.summary.branches[0].partial);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a check pinned to a non-Actions app is not applicable, not a finding', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const api = protectionStub(ok(rulesWith({ context: 'ci/circleci: build', integration_id: 18001 })));
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api });
    assert.deepEqual(r.findings, []);
    assert.equal(r.summary.branches[0].notApplicable[0].check, 'ci/circleci: build');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unpinned check another app reported on the branch tip is not applicable; app-produced names are recorded', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    const api = stub({
      [`repos/${SLUG}/rules/branches/main`]: ok(rulesWith('ci/circleci: build', 'CodeQL', 'Analyze (javascript-typescript)')),
      [`repos/${SLUG}/commits/main/status`]: ok({ statuses: [{ context: 'ci/circleci: build' }] }),
    });
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api });
    assert.deepEqual(r.findings, []);
    assert.equal(r.summary.branches[0].notApplicable.length, 1);
    assert.deepEqual(r.summary.branches[0].external.map((e) => e.check), ['Analyze (javascript-typescript)', 'CodeQL']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a name that cannot be settled statically covers its prefix and is said so', () => {
  const dyn = `on: push
jobs:
  e2e:
    name: e2e \${{ inputs.suite }}
    runs-on: ubuntu-latest
    steps: [{ run: 'true' }]
`;
  const dir = repoWith({ 'dyn.yml': dyn });
  try {
    const api = protectionStub(ok(rulesWith('e2e smoke', 'docs')));
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api });
    assert.deepEqual(r.findings.map((f) => f.check), ['docs']);
    assert.equal(r.summary.branches[0].coveredByUnresolved[0].check, 'e2e smoke');
    assert.match(r.findings[0].detail, /could not be settled statically .*"e2e "/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reusable workflow callers report as "<caller> / <called>"', () => {
  const called = `on: workflow_call
jobs:
  unit:
    name: Unit
    runs-on: ubuntu-latest
    steps: [{ run: 'true' }]
`;
  const caller = `on: pull_request
jobs:
  tests:
    uses: ./.github/workflows/reusable.yml
  remote:
    uses: other-org/shared/.github/workflows/x.yml@v1
`;
  const p = producibleNames([{ path: '.github/workflows/reusable.yml', text: called }, { path: '.github/workflows/caller.yml', text: caller }]);
  assert.deepEqual(p.names.map((n) => n.name), ['tests / Unit']);
  assert.deepEqual(p.wild.map((w) => w.prefix), ['remote / ']);
});

test('a workflow that does not parse makes the rule unmeasured, not quieter', () => {
  const dir = repoWith({ 'ci.yml': CI, 'bad.yml': 'jobs: [\n' });
  try {
    const r = requiredCheckOrphans({ slug: SLUG, branches: ['main'], repoDir: dir, api: protectionStub(ok(rulesWith('e2e'))) });
    assert.match(r.unmeasured, /could not be read or parsed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the API shapes: rulesets and classic, de-duplicated', () => {
  assert.deepEqual(requiredFromRules([{ type: 'pull_request' }, ...rulesWith({ context: 'a', integration_id: 15368 })]), [{ context: 'a', appId: 15368 }]);
  assert.deepEqual(requiredFromClassic({ contexts: ['a', 'b'], checks: [{ context: 'a', app_id: 1 }] }), [{ context: 'a', appId: 1 }, { context: 'b', appId: null }]);
});

test('unmeasured folds into summary.unmeasured and leaves the other rules standing', () => {
  const runs = ['3', '2', '1'].map((d) => ({ path: 'ci.yml', name: 'CI', head_branch: 'main', event: 'push', conclusion: 'failure', created_at: `2024-01-0${d}T00:00:00Z` }));
  const out = mergeRequiredChecks(assess({ repo: { default_branch: 'main' }, runs, jobsByRun: {} }), { summary: {}, unmeasured: 'no access' });
  assert.equal(out.summary.findings, 1);
  assert.equal(out.findings[0].rule, 'ci-red-streak');
  assert.deepEqual(out.summary.unmeasured, [{ rule: 'required-check-orphan', reason: 'no access' }]);
  assert.equal(out.summary.void, false);
});

test('end to end: a 403 on branch protection leaves the lane measured and the rule unmeasured', () => {
  const dir = repoWith({ 'ci.yml': CI });
  try {
    for (const args of [['init', '-q'], ['remote', 'add', 'origin', `https://github.com/${SLUG}.git`]]) {
      assert.equal(scannedGit(dir, args).status, 0);
    }
    const run = { id: 7, path: '.github/workflows/ci.yml', name: 'CI', head_branch: 'main', event: 'push', conclusion: 'success', created_at: '2024-01-01T00:00:00Z' };
    const api = stub({
      [`repos/${SLUG}`]: ok({ private: false, default_branch: 'main' }),
      [`repos/${SLUG}/actions/runs?per_page=30`]: ok({ workflow_runs: [run] }),
      [`repos/${SLUG}/actions/runs/7/jobs?filter=latest&per_page=100`]: ok({ jobs: [] }),
      [`repos/${SLUG}/rules/branches/main`]: fail(403, 'Forbidden'),
      [`repos/${SLUG}/branches/main/protection/required_status_checks`]: fail(403, 'Forbidden'),
    });
    const out = actionsHealth(dir, {}, { api });
    assert.equal(out.summary.void, false);
    assert.equal(out.summary.findings, 0);
    assert.equal(out.summary.unmeasured[0].rule, 'required-check-orphan');

    const flagged = actionsHealth(dir, { CW_ACTIONS_HEALTH_BRANCHES: 'main' }, { api: (p) => (p === `repos/${SLUG}/rules/branches/main` ? ok(rulesWith('e2e')) : api(p)) });
    assert.equal(flagged.summary.byRule['required-check-orphan'], 1);
    assert.equal(flagged.summary.unmeasured, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
