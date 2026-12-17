// bin/config-keys.mjs over fixtures in a temp dir, reached through CW_CONFIG_KEYS_ROOT.
// Each rule both ways (a misspelt key fires, the correct key stays quiet), a mutation per rule (fix
// the misspelling in the firing tree and the finding goes), a file that will not parse lands in
// unparseableFiles and makes the report partial rather than clean, no configured value reaches the
// report, and every allowlist carries checkedAt and a source URL. The workflow lists are held equal
// to the workflow schema vendored in lib/actions-schema.mjs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  scanConfigKeys, loadLists, listProblems, editDistance, nearestKey, pointerOf, listsPath, RULE_CWE, RULE_SEV,
} from '../config-keys.mjs';
import { parseRuleCounts } from '../lib/report-parsers/sast-lint.mjs';
import { definitions } from '../../lib/actions-schema.mjs';
import { validateAgainstSchema } from '../../monitor/registry.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(HERE, '..', 'config-keys.mjs');
const WF = '.github/workflows';

function tree(files) {
  const d = mkdtempSync(join(tmpdir(), 'cw-cfgkeys-'));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), body);
  }
  return d;
}

function run(root, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (root !== undefined) env.CW_CONFIG_KEYS_ROOT = root; else delete env.CW_CONFIG_KEYS_ROOT;
  const r = spawnSync(process.execPath, [BIN], { encoding: 'utf8', env });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* asserted by callers */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

const VALUE = 'canary-value-must-not-travel';
const rows = (out, rule) => out.findings.filter((f) => f.rule === rule).map((f) => `${f.path}#${f.pointer}`).sort();

// ── fixtures: each FIRING file differs from its QUIET twin only in the misspelt keys ──────────────
const WORKFLOW_FIRING = `name: ci
on:
  push:
    branch: [main]
  pull_reqest:
  workflow_dispatch:
    inputs:
      level:
        descripton: ${VALUE}
        type: string
permisions:
  contents: read
jobs:
  build:
    runs_on: ubuntu-latest
    permissions:
      contens: read
    timeout-minute: 10
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - name: test
        run: echo ${VALUE}
        working-dir: sub
        continue-on-eror: true
  call:
    uses: ./.github/workflows/reuse.yml
    secret: inherit
`;
const WORKFLOW_QUIET = WORKFLOW_FIRING
  .replace('branch:', 'branches:').replace('pull_reqest:', 'pull_request:').replace('descripton:', 'description:')
  .replace('permisions:', 'permissions:').replace('runs_on:', 'runs-on:').replace('contens:', 'contents:')
  .replace('timeout-minute:', 'timeout-minutes:').replace('working-dir:', 'working-directory:')
  .replace('continue-on-eror:', 'continue-on-error:').replace('secret: inherit', 'secrets: inherit');
const WORKFLOW_POINTERS = [
  '/jobs/build/permissions/contens', '/jobs/build/runs_on', '/jobs/build/steps/1/continue-on-eror',
  '/jobs/build/steps/1/working-dir', '/jobs/build/timeout-minute', '/jobs/call/secret', '/on/pull_reqest',
  '/on/push/branch', '/on/workflow_dispatch/inputs/level/descripton', '/permisions',
].map((p) => `${WF}/ci.yml#${p}`).sort();

const DEPENDABOT_FIRING = `version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
      tme: "05:00"
    open-pull-request-limit: 5
    groups:
      dev:
        dependency-type: development
        pattern: ["*"]
registries:
  npmjs:
    type: npm-registry
    url: https://registry.npmjs.org
    tokn: \${{ secrets.${VALUE} }}
`;
const DEPENDABOT_QUIET = DEPENDABOT_FIRING.replace('tme:', 'time:').replace('open-pull-request-limit:', 'open-pull-requests-limit:')
  .replace('pattern:', 'patterns:').replace('tokn:', 'token:');

const PACKAGE_FIRING = JSON.stringify({ name: 'x', version: '1.0.0', engine: { node: VALUE }, script: { test: VALUE }, '//': 'note', _resolved: 'y' }, null, 2);
const PACKAGE_QUIET = PACKAGE_FIRING.replace('"engine"', '"engines"').replace('"script"', '"scripts"');

const TSCONFIG_FIRING = `{
  // comments and trailing commas are TypeScript's grammar
  "extends": "./base.json",
  "compilerOptions": {
    "strictNullCheck": true,
    "noUnusedLocal": true,
    "SkipLibCheck": true,
    "madeUpFlag": "${VALUE}",
  },
  "ts-node": { "esm": true },
  "includ": ["src"],
}
`;
const TSCONFIG_QUIET = TSCONFIG_FIRING.replace('"strictNullCheck"', '"strictNullChecks"').replace('"noUnusedLocal"', '"noUnusedLocals"')
  .replace('"madeUpFlag"', '"declaration"').replace('"includ"', '"include"');

describe('config-unknown-key-workflow', () => {
  test('a misspelt key at every checked level fires, with its pointer and nearest known key', () => {
    const out = run(tree({ [`${WF}/ci.yml`]: WORKFLOW_FIRING })).json;
    assert.deepEqual(rows(out, 'config-unknown-key-workflow'), WORKFLOW_POINTERS);
    const perm = out.findings.find((f) => f.pointer === '/permisions');
    assert.equal(perm.key, 'permisions');
    assert.equal(perm.suggestion, 'permissions');
    assert.equal(perm.sev, 'med');
    assert.equal(perm.cwe, 'CWE-1188');
    assert.match(perm.detail, /did you mean "permissions"/);
    assert.equal(out.findings.find((f) => f.pointer === '/on/pull_reqest').suggestion, 'pull_request');
  });
  test('the correctly spelt workflow is quiet, and fixing the typos silences every finding (mutation)', () => {
    const out = run(tree({ [`${WF}/ci.yml`]: WORKFLOW_QUIET })).json;
    assert.deepEqual(out.findings, []);
    assert.equal(out.summary.filesScannedByKind.workflow, 1);
    assert.equal(out.summary.partial, false);
  });
  test('an event named as a scalar or in a list is checked at its own pointer', () => {
    const out = run(tree({
      [`${WF}/a.yml`]: 'on: pushh\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: "true"\n',
      [`${WF}/b.yml`]: 'on: [push, pull_requests]\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: "true"\n',
    })).json;
    assert.deepEqual(rows(out, 'config-unknown-key-workflow'), [`${WF}/a.yml#/on`, `${WF}/b.yml#/on/1`]);
  });
  test('a reusable-workflow job is read against the reusable-job keys, so runs-on there is unknown', () => {
    const out = run(tree({ [`${WF}/r.yml`]: 'on: push\njobs:\n  call:\n    uses: o/r/.github/workflows/x.yml@v1\n    runs-on: x\n' })).json;
    assert.deepEqual(rows(out, 'config-unknown-key-workflow'), [`${WF}/r.yml#/jobs/call/runs-on`]);
  });
  test('CW_CONFIG_KEYS_WORKFLOW_EXTRA adds a key, read at call time', () => {
    const root = tree({ [`${WF}/x.yml`]: 'on: push\nx-custom: 1\njobs: {}\n' });
    assert.equal(run(root).json.findings.length, 1);
    assert.equal(run(root, { CW_CONFIG_KEYS_WORKFLOW_EXTRA: 'x-custom' }).json.findings.length, 0);
  });
});

describe('config-unknown-key-dependabot', () => {
  test('misspelt keys in updates, schedule, groups and registries fire', () => {
    const out = run(tree({ '.github/dependabot.yml': DEPENDABOT_FIRING })).json;
    assert.deepEqual(rows(out, 'config-unknown-key-dependabot'), [
      '/registries/npmjs/tokn', '/updates/0/groups/dev/pattern', '/updates/0/open-pull-request-limit', '/updates/0/schedule/tme',
    ].map((p) => `.github/dependabot.yml#${p}`));
    assert.equal(out.findings.find((f) => f.key === 'open-pull-request-limit').suggestion, 'open-pull-requests-limit');
    assert.ok(out.findings.every((f) => f.sev === 'med' && f.cwe === 'CWE-1188'));
  });
  test('the correctly spelt file is quiet (mutation)', () => {
    const out = run(tree({ '.github/dependabot.yaml': DEPENDABOT_QUIET })).json;
    assert.deepEqual(out.findings, []);
    assert.equal(out.summary.filesScannedByKind.dependabot, 1);
  });
});

describe('config-unknown-key-package', () => {
  test('an unknown top-level key fires at low severity; _ and // keys are accepted', () => {
    const out = run(tree({ 'package.json': PACKAGE_FIRING, 'pkg/sub/package.json': PACKAGE_FIRING })).json;
    assert.deepEqual(rows(out, 'config-unknown-key-package'), ['package.json#/engine', 'package.json#/script', 'pkg/sub/package.json#/engine', 'pkg/sub/package.json#/script']);
    const f = out.findings.find((x) => x.key === 'engine');
    assert.equal(f.sev, 'low');
    assert.equal(f.suggestion, 'engines');
  });
  test('the correctly spelt manifest is quiet (mutation), and node_modules is not walked', () => {
    const out = run(tree({ 'package.json': PACKAGE_QUIET, 'node_modules/dep/package.json': PACKAGE_FIRING })).json;
    assert.deepEqual(out.findings, []);
    assert.equal(out.summary.filesScannedByKind.package, 1);
  });
  test('CW_CONFIG_KEYS_PACKAGE_EXTRA adds tool keys, read at call time', () => {
    const root = tree({ 'package.json': JSON.stringify({ name: 'x', myTool: {} }) });
    assert.equal(run(root).json.findings.length, 1);
    assert.equal(run(root, { CW_CONFIG_KEYS_PACKAGE_EXTRA: 'other, myTool' }).json.findings.length, 0);
  });
});

describe('config-unknown-key-tsconfig', () => {
  test('unknown compilerOptions fire; a near-miss top-level key fires; another tool\'s key does not', () => {
    const out = run(tree({ 'tsconfig.json': TSCONFIG_FIRING, 'web/jsconfig.json': TSCONFIG_FIRING })).json;
    const expect = ['/compilerOptions/madeUpFlag', '/compilerOptions/noUnusedLocal', '/compilerOptions/strictNullCheck', '/includ'];
    assert.deepEqual(rows(out, 'config-unknown-key-tsconfig'), [...expect.map((p) => `tsconfig.json#${p}`), ...expect.map((p) => `web/jsconfig.json#${p}`)].sort());
    assert.equal(out.findings.find((f) => f.key === 'strictNullCheck').suggestion, 'strictNullChecks');
    assert.equal(out.findings.find((f) => f.key === 'madeUpFlag').suggestion, undefined);
    assert.ok(!out.findings.some((f) => f.key === 'SkipLibCheck'), 'TypeScript reads option names case-insensitively');
  });
  test('the correctly spelt tsconfig is quiet (mutation), tsconfig.*.json included', () => {
    const out = run(tree({ 'tsconfig.build.json': TSCONFIG_QUIET })).json;
    assert.deepEqual(out.findings, []);
    assert.equal(out.summary.filesScannedByKind.tsconfig, 1);
  });
});

describe('could not measure', () => {
  test('a file that does not parse is named with its reason and the report is partial, never clean', () => {
    const out = run(tree({
      'package.json': '{ "name": "x", ',
      'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
      [`${WF}/bad.yml`]: 'on: push\njobs:\n  j:\n      runs-on: x\n    steps: []\n',
    })).json;
    assert.deepEqual(out.summary.unparseableFiles.map((f) => f.path), [`${WF}/bad.yml`, 'package.json']);
    assert.ok(out.summary.unparseableFiles.every((f) => typeof f.why === 'string' && f.why));
    assert.equal(out.summary.partial, true);
    assert.equal(out.findings.length, 0);
    const graded = parseRuleCounts(writeReport(out));
    assert.equal(graded.ok, false);
    assert.equal(graded.sev, 'noscan', 'zero findings beside an unparseable file must not read as clean');
  });
  test('a tree where nothing parses is a stated void', () => {
    const out = run(tree({ 'package.json': 'not json' })).json;
    assert.equal(out.summary.filesScanned, 0);
    assert.equal(out.summary.void, true);
    assert.match(out.summary.voidReason, /none could be read or parsed/);
    assert.equal(parseRuleCounts(writeReport(out)).sev, 'noscan');
  });
  test('a tree with no configuration files is a stated void', () => {
    const out = run(tree({ 'README.md': 'x' })).json;
    assert.equal(out.summary.void, true);
    assert.match(out.summary.voidReason, /no workflow/);
  });
  test('a linked config file is not followed and makes the report partial', () => {
    const root = tree({ 'real.json': PACKAGE_QUIET });
    symlinkSync(join(root, 'real.json'), join(root, 'package.json'));
    const out = run(root).json;
    assert.deepEqual(out.summary.linksNotFollowed, ['package.json']);
    assert.equal(out.summary.partial, true);
  });
  test('an unusable allowlist file is a could-not-run, exit 2', () => {
    const lists = join(tree({ 'l.json': JSON.stringify({ lists: { 'package.top': { keys: ['name'] } } }) }), 'l.json');
    const r = run(tree({ 'package.json': PACKAGE_QUIET }), { CW_CONFIG_KEYS_LISTS: lists });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /checkedAt/);
  });
  test('an unreadable root is exit 2', () => {
    assert.equal(run('/nonexistent/cw-config-keys').status, 2);
  });
});

function writeReport(out) {
  const p = join(mkdtempSync(join(tmpdir(), 'cw-cfgkeys-rep-')), 'config-keys.json');
  writeFileSync(p, JSON.stringify(out));
  return p;
}

describe('report hygiene', () => {
  test('no configured value reaches the report', () => {
    const r = run(tree({
      [`${WF}/ci.yml`]: WORKFLOW_FIRING, '.github/dependabot.yml': DEPENDABOT_FIRING, 'package.json': PACKAGE_FIRING, 'tsconfig.json': TSCONFIG_FIRING,
    }));
    assert.equal(r.status, 0);
    assert.ok(r.json.findings.length > 0);
    assert.ok(!r.stdout.includes(VALUE));
  });
  test('the output is byte-stable for the same tree', () => {
    const root = tree({ [`${WF}/ci.yml`]: WORKFLOW_FIRING, 'package.json': PACKAGE_FIRING, 'tsconfig.json': TSCONFIG_FIRING });
    assert.equal(run(root).stdout, run(root).stdout);
  });
  test('identity is (rule, path, pointer): unique per report, and no line number is carried', () => {
    const out = run(tree({ [`${WF}/ci.yml`]: WORKFLOW_FIRING, 'package.json': PACKAGE_FIRING, 'tsconfig.json': TSCONFIG_FIRING })).json;
    const ids = out.findings.map((f) => `${f.rule}|${f.path}|${f.pointer}`);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(out.findings.every((f) => !('line' in f)));
    const moved = run(tree({ [`${WF}/ci.yml`]: `# a comment that moves every line\n\n${WORKFLOW_FIRING}`, 'package.json': PACKAGE_FIRING, 'tsconfig.json': TSCONFIG_FIRING })).json;
    assert.deepEqual(moved.findings, out.findings);
  });
  test('rule table: four rules, CWE-1188, package low and the rest med', () => {
    assert.deepEqual(RULE_SEV, {
      'config-unknown-key-workflow': 'med', 'config-unknown-key-tsconfig': 'med', 'config-unknown-key-dependabot': 'med', 'config-unknown-key-package': 'low',
    });
    assert.ok(Object.values(RULE_CWE).every((c) => c === 'CWE-1188'));
  });
  test('scanConfigKeys takes the lists as a parameter, so a library caller is pure', () => {
    const out = scanConfigKeys(tree({ 'package.json': PACKAGE_FIRING }), { lists: loadLists() });
    assert.equal(out.tool, 'config-keys');
    assert.equal(out.findings.length, 2);
  });
});

describe('nearest key and pointers', () => {
  test('edit distance counts a swap of neighbours as one', () => {
    assert.equal(editDistance('permisions', 'permissions'), 1);
    assert.equal(editDistance('enigne', 'engine'), 1);
    assert.equal(editDistance('abc', 'xyzzy'), 3);
  });
  test('the suggestion is within two edits, never for a key shorter than the distance', () => {
    assert.equal(nearestKey('engnies', ['engines', 'name']), 'engines');
    assert.equal(nearestKey('totally-unrelated', ['engines']), null);
    assert.equal(nearestKey('x', ['on']), null);
  });
  test('pointers escape ~ and / as RFC 6901 says', () => {
    assert.equal(pointerOf(['a/b', 'c~d']), '/a~1b/c~0d');
    assert.equal(pointerOf([]), '');
  });
});

describe('allowlists', () => {
  const doc = JSON.parse(readFileSync(listsPath(), 'utf8'));
  test('every list carries checkedAt, an https source URL and a how', () => {
    assert.deepEqual(listProblems(doc), []);
    for (const [id, l] of Object.entries(doc.lists)) {
      assert.match(l.checkedAt, /^\d{4}-\d{2}-\d{2}$/, id);
      assert.match(l.source, /^https:\/\/\S+$/, id);
      assert.equal(typeof l.how, 'string', id);
      assert.ok(l.how.length > 0, id);
      assert.deepEqual(l.keys, [...new Set(l.keys)].sort(), `${id}: keys sorted and unique`);
    }
  });
  test('listProblems names a list with no checkedAt or source', () => {
    assert.deepEqual(listProblems({ lists: { a: { keys: ['x'] } } }), ['a: checkedAt is not a YYYY-MM-DD date', 'a: source is not an https URL']);
  });
  test('the workflow lists equal the workflow schema vendored in lib/actions-schema.mjs', () => {
    const props = (n) => Object.keys(definitions[n].mapping.properties);
    const mapOf = (n, seen = new Set()) => {
      if (seen.has(n)) return [];
      seen.add(n);
      const x = definitions[n];
      if (!x) return [];
      if (x.mapping) return Object.keys(x.mapping.properties || {});
      return (x['one-of'] || []).flatMap((m) => mapOf(m, seen));
    };
    const sorted = (a) => [...new Set(a)].sort();
    const events = definitions['on-mapping-strict'].mapping.properties;
    const want = {
      'workflow.top': props('workflow-root'),
      'workflow.on': Object.keys(events),
      ...Object.fromEntries(Object.entries(events).map(([ev, def]) => [`workflow.on.${ev}`, mapOf(def)])),
      'workflow.schedule': props('cron-mapping'),
      'workflow.dispatch-input': props('workflow-dispatch-input'),
      'workflow.call-input': props('workflow-call-input-definition'),
      'workflow.call-output': props('workflow-call-output-definition'),
      'workflow.call-secret': props('workflow-call-secret-mapping-definition'),
      'workflow.permissions': props('permissions-mapping'),
      'workflow.defaults': props('workflow-defaults'),
      'workflow.defaults-run': props('workflow-defaults-run'),
      'workflow.concurrency': props('concurrency-mapping'),
      'workflow.job': props('job-factory'),
      'workflow.reusable-job': props('workflow-job'),
      'workflow.strategy': props('strategy'),
      'workflow.runs-on': props('runs-on-mapping'),
      'workflow.environment': props('job-environment-mapping'),
      'workflow.container': props('container-mapping'),
      'workflow.service': props('service-container-mapping'),
      'workflow.credentials': props('container-registry-credentials'),
      'workflow.step': ['run-step', 'regular-step', 'wait-step', 'wait-all-step', 'cancel-step', 'parallel-step'].flatMap(props),
    };
    const have = Object.fromEntries(Object.entries(doc.lists).filter(([id]) => id.startsWith('workflow.')).map(([id, l]) => [id, l.keys]));
    assert.deepEqual(have, Object.fromEntries(Object.entries(want).map(([id, keys]) => [id, sorted(keys)])));
  });
});

test('manifests/config-keys.json holds to schema/config-keys.schema.json', () => {
  const root = resolve(HERE, '..', '..');
  const doc = JSON.parse(readFileSync(join(root, 'manifests', 'config-keys.json'), 'utf8'));
  assert.deepEqual(validateAgainstSchema(doc, { path: join(root, 'schema', 'config-keys.schema.json') }).errors, []);
});
