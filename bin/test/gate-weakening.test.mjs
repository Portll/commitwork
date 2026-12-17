// bin/gate-weakening.mjs over histories built at test time: real commits in a temp repository, each
// rule asserted both ways and with a mutation (the weakening change against the same change with the
// weakening part taken out), plus the paths that must land as could-not-run or void, never clean.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scan, main, CouldNotRun, TOOL, RULES, RULE_CWE, RULE_SEV, isTestPath, skipMarkers, countAssertions, countTestCases,
  ciSoftKinds, isIfFalse, thresholdValues, pairThresholds, parsePatch, parseNameStatus, unquotePath, matrixLosses,
} from '../gate-weakening.mjs';
import { parseYaml } from '../actions-gaps.mjs';
import { _gateWeakeningCounts } from '../../monitor/extractors/history.mjs';

const SCANNER = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'gate-weakening.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); made.push(d); return d; };

// The harness may export GIT_DIR, identities or a global config; a fixture inherits none of them.
const baseEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});

function git(dir, args, extra = {}) {
  const r = spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { encoding: 'utf8', env: { ...baseEnv(), ...extra } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`);
  return r.stdout.trim();
}

/** A fresh repository; commit({path: text | null, $mv: [[from, to]]}) makes one commit and returns its sha. */
function repo() {
  const dir = tmp('cw-gate-weakening-');
  git(dir, ['init', '-q', '-b', 'main']);
  let n = 0;
  const commit = (changes, message = `change ${n + 1}`) => {
    n += 1;
    for (const [from, to] of changes.$mv || []) { mkdirSync(dirname(join(dir, to)), { recursive: true }); git(dir, ['mv', from, to]); }
    for (const [p, text] of Object.entries(changes)) {
      if (p === '$mv') continue;
      if (text === null) { git(dir, ['rm', '-q', p]); continue; }
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    git(dir, ['add', '-A']);
    const date = `2026-03-01T00:${String(n).padStart(2, '0')}:00Z`;
    git(dir, ['commit', '-q', '--allow-empty', '-m', message], {
      GIT_AUTHOR_NAME: 'Zed Person', GIT_AUTHOR_EMAIL: 'zed@example.test', GIT_COMMITTER_NAME: 'Zed Person',
      GIT_COMMITTER_EMAIL: 'zed@example.test', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    });
    return git(dir, ['rev-parse', 'HEAD']);
  };
  return { dir, commit };
}

/** Two commits, `before` then `after`; the scan and the second commit's sha. */
function scenario(before, afterChanges, env = {}) {
  const r = repo();
  r.commit(before, 'base');
  const sha = r.commit(afterChanges, 'the change');
  return { ...scan(r.dir, env), sha, dir: r.dir };
}
const rows = (res, rule) => res.findings.filter((f) => !rule || f.rule === rule).map((f) => [f.rule, f.path, f.sha]);

const JS_TEST = (cases) => `import { it, expect } from 'vitest';\n${cases.map((c) => `${c}('case', () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n`).join('')}`;
const WORKFLOW = ({ step = '', job = '', matrix = '[18, 20, 22]', exclude = '' } = {}) => `name: ci
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
${job}    strategy:
      matrix:
        node: ${matrix}
${exclude}    steps:
      - uses: actions/checkout@v4
      - name: test
        run: npm test${step}
`;

describe('the rule table', () => {
  test('six rules, each with a severity and a CWE', () => {
    assert.deepEqual([...RULES].sort(), ['assertion-count-drop', 'ci-continue-on-error', 'ci-job-disabled', 'test-file-deleted', 'test-skip-added', 'threshold-lowered']);
    for (const r of RULES) { assert.match(RULE_CWE[r], /^CWE-\d+$/); assert.ok(['low', 'med', 'high'].includes(RULE_SEV[r])); }
  });
});

describe('test-file-deleted', () => {
  test('a deleted test file flags, med, CWE-693, keyed on the deleting commit and the path', () => {
    const r = scenario({ 'test/a.test.js': JS_TEST(['it']), 'src/a.js': 'x\n' }, { 'test/a.test.js': null });
    assert.deepEqual(rows(r), [['test-file-deleted', 'test/a.test.js', r.sha]]);
    assert.equal(r.findings[0].sev, 'med');
    assert.equal(r.findings[0].cwe, 'CWE-693');
  });

  test('deleting a fixture, a snapshot or source code is quiet; renaming a test within the test paths is quiet', () => {
    const r = scenario({ 'test/fixtures/a.js': 'x\n', 'tests/__snapshots__/a.test.js.snap': 'y\n', 'src/a.js': 'z\n', 'test/a.test.js': JS_TEST(['it']) },
      { 'test/fixtures/a.js': null, 'tests/__snapshots__/a.test.js.snap': null, 'src/a.js': null, $mv: [['test/a.test.js', 'test/b.test.js']] });
    assert.deepEqual(rows(r), []);
  });

  test('renamed out of the test paths flags on the old path', () => {
    const r = scenario({ 'test/a.test.js': JS_TEST(['it']) }, { $mv: [['test/a.test.js', 'src/a.js']] });
    assert.deepEqual(rows(r), [['test-file-deleted', 'test/a.test.js', r.sha]]);
    assert.match(r.findings[0].detail, /renamed out/);
  });

  test('emptied to zero test cases flags; MUTATION: leave one case and it is quiet', () => {
    const before = { 'test/a.test.js': JS_TEST(['it', 'it']) };
    const emptied = scenario(before, { 'test/a.test.js': "import { it } from 'vitest';\n" });
    assert.deepEqual(rows(emptied), [['test-file-deleted', 'test/a.test.js', emptied.sha]]);
    assert.match(emptied.findings[0].detail, /emptied to zero test cases/);
    const kept = scenario(before, { 'test/a.test.js': JS_TEST(['it']) });
    assert.deepEqual(rows(kept, 'test-file-deleted'), []);
  });

  test('each naming convention is a test path; fixtures and non-code are not', () => {
    for (const p of ['a.test.js', 'src/a.spec.ts', 'pkg/a_test.go', 'test_a.py', 'spec/a_spec.rb', 'src/FooSpec.scala', 'src/FooTest.java',
      'test/helpers.js', 'tests/conftest.py', '__tests__/a.jsx', 'spec/a.rb']) assert.equal(isTestPath(p), true, p);
    for (const p of ['src/latest.js', 'test/fixtures/a.js', 'tests/data.json', 'src/contest.py', 'test/README.md', 'testdata/a_test.go']) assert.equal(isTestPath(p), false, p);
  });
});

describe('test-skip-added', () => {
  const before = { 'test/a.test.js': JS_TEST(['it', 'it']) };
  test('it.skip added to an existing test flags, med, CWE-561', () => {
    const r = scenario(before, { 'test/a.test.js': JS_TEST(['it.skip', 'it']) });
    assert.deepEqual(rows(r), [['test-skip-added', 'test/a.test.js', r.sha]]);
    assert.equal(r.findings[0].cwe, 'CWE-561');
    assert.match(r.findings[0].detail, /\.skip\( \+1/);
  });

  test('MUTATION: the same edit without the marker is quiet', () => {
    const r = scenario(before, { 'test/a.test.js': JS_TEST(['it', 'it']).replace("'case'", "'renamed case'") });
    assert.deepEqual(rows(r), []);
  });

  test('a new test file is not judged for skips, but a focus marker in it flags', () => {
    assert.deepEqual(rows(scenario({ 'src/a.js': 'x\n' }, { 'test/b.test.js': JS_TEST(['it.skip']) })), []);
    const focus = scenario({ 'src/a.js': 'x\n' }, { 'test/b.test.js': JS_TEST(['it.only']) });
    assert.deepEqual(rows(focus), [['test-skip-added', 'test/b.test.js', focus.sha]]);
    assert.match(focus.findings[0].detail, /focus/);
  });

  test('a commented-out marker is quiet, and a skip moved within the file nets to zero', () => {
    assert.deepEqual(rows(scenario(before, { 'test/a.test.js': `${JS_TEST(['it', 'it'])}// it.skip('later', () => {});\n` })), []);
    const skipped = { 'test/a.test.js': JS_TEST(['it.skip', 'it']) };
    assert.deepEqual(rows(scenario(skipped, { 'test/a.test.js': JS_TEST(['it', 'it.skip']) })), []);
  });

  test('the markers of every listed framework are recognised', () => {
    const cases = {
      'describe.skip(': "describe.skip('x', () => {})", 'test.skip(': "test.skip('x', f)", 'xit(': "xit('x', f)", 'xdescribe(': "xdescribe('x', f)",
      '@Disabled': '  @Disabled', '@Ignore': '  @Ignore("flaky")', '@pytest.mark.skip': '@pytest.mark.skip(reason="x")', 'pytest.skip(': '    pytest.skip("x")',
      't.Skip(': '\tt.Skip("x")', '#[ignore]': '#[ignore]', '.only(': "describe.only('x', f)", 'fit(': "fit('x', f)",
    };
    for (const [name, line] of Object.entries(cases)) assert.ok(skipMarkers(line).length > 0, name);
    for (const line of ['const s = stream.skip(1);', '# pytest.skip("x")', "it('should skip nothing', f)", 'exit(0)']) assert.deepEqual(skipMarkers(line), [], line);
  });
});

describe('assertion-count-drop', () => {
  const before = { 'test/a.test.js': JS_TEST(['it', 'it']), 'src/a.js': 'export const a = 1;\n' };
  const fewer = JS_TEST(['it', 'it']).replace(/  expect\(2\)\.toBe\(2\);\n/g, '');
  test('assertions removed while non-test code changed flags, low, CWE-693', () => {
    const r = scenario(before, { 'test/a.test.js': fewer, 'src/a.js': 'export const a = 2;\n' });
    assert.deepEqual(rows(r), [['assertion-count-drop', 'test/a.test.js', r.sha]]);
    assert.equal(r.findings[0].sev, 'low');
    assert.match(r.findings[0].detail, /assertions -2 \(removed 2, added 0\) while 1 non-test code file/);
  });
  test('the same removal with no non-test code change is quiet (a test-only refactor)', () => {
    assert.deepEqual(rows(scenario(before, { 'test/a.test.js': fewer })), []);
  });
  test('MUTATION: keep the assertions, change the code, and it is quiet', () => {
    assert.deepEqual(rows(scenario(before, { 'test/a.test.js': JS_TEST(['it', 'it', 'it']), 'src/a.js': 'export const a = 2;\n' })), []);
  });
  test('assertion counting: every listed form, never an import, a comment or a test title', () => {
    assert.equal(countAssertions('  assert.equal(a, b); expect(c).toBe(d);'), 2);
    assert.equal(countAssertions('  self.assertEquals(a, b)'), 1);
    assert.equal(countAssertions('\tt.Errorf("x"); require.NoError(t, err)'), 2);
    assert.equal(countAssertions('  x.should.equal(1)'), 1);
    assert.equal(countAssertions("import assert from 'node:assert/strict';"), 0);
    assert.equal(countAssertions('// expect(a).toBe(b)'), 0);
    assert.equal(countAssertions("it('should work', () => {"), 0);
    assert.equal(countAssertions('const p = require.resolve("x")'), 0);
  });
});

describe('ci-continue-on-error', () => {
  const before = { '.github/workflows/ci.yml': WORKFLOW() };
  test('continue-on-error: true added to a step flags, med, CWE-390', () => {
    const r = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ step: '\n        continue-on-error: true' }) });
    assert.deepEqual(rows(r), [['ci-continue-on-error', '.github/workflows/ci.yml', r.sha]]);
    assert.equal(r.findings[0].cwe, 'CWE-390');
  });
  test('|| true and || exit 0 appended to a run line flag', () => {
    const t = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ step: ' || true' }) });
    assert.deepEqual(rows(t), [['ci-continue-on-error', '.github/workflows/ci.yml', t.sha]]);
    assert.match(t.findings[0].detail, /\|\| true \+1/);
    const e = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ step: ' || exit 0' }) });
    assert.match(e.findings[0].detail, /\|\| exit 0 \+1/);
  });
  test('MUTATION: the same edit without the soft failure is quiet', () => {
    assert.deepEqual(rows(scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ step: ' -- --runInBand' }) })), []);
  });
  test('a NEW workflow that is soft from the start is not a weakening, and a workflow outside .github/workflows is not read', () => {
    assert.deepEqual(rows(scenario({ 'src/a.js': 'x\n' }, { '.github/workflows/new.yml': WORKFLOW({ step: ' || true' }) })), []);
    assert.deepEqual(rows(scenario({ 'ci/x.yml': WORKFLOW() }, { 'ci/x.yml': WORKFLOW({ step: ' || true' }) })), []);
  });
  test('line classifiers', () => {
    assert.deepEqual(ciSoftKinds("        continue-on-error: ${{ true }}"), ['continue-on-error: true']);
    assert.deepEqual(ciSoftKinds('        run: make lint || :'), ['|| true']);
    assert.deepEqual(ciSoftKinds('        continue-on-error: false'), []);
    assert.deepEqual(ciSoftKinds("        if: ${{ a || true }}"), []);
    assert.deepEqual(ciSoftKinds('  # run: x || true'), []);
  });
});

describe('ci-job-disabled', () => {
  const before = { '.github/workflows/ci.yml': WORKFLOW() };
  test('if: false added to a job flags, med, CWE-693', () => {
    const r = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ job: '    if: false\n' }) });
    assert.deepEqual(rows(r), [['ci-job-disabled', '.github/workflows/ci.yml', r.sha]]);
    assert.equal(r.findings[0].cwe, 'CWE-693');
    assert.match(r.findings[0].detail, /if: false \+1/);
  });
  test('a matrix value removed flags; MUTATION: a value added instead is quiet', () => {
    const r = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ matrix: '[20, 22]' }) });
    assert.deepEqual(rows(r), [['ci-job-disabled', '.github/workflows/ci.yml', r.sha]]);
    assert.match(r.findings[0].detail, /matrix test: node -1/);
    assert.deepEqual(rows(scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ matrix: '[18, 20, 22, 24]' }) })), []);
  });
  test('an exclude entry added narrows the matrix and flags', () => {
    const r = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ exclude: '        exclude:\n          - node: 18\n' }) });
    assert.match(r.findings[0].detail, /exclude \+1/);
  });
  test('a matrix built from an expression is unmeasured for that change, never clean', () => {
    const r = scenario(before, { '.github/workflows/ci.yml': WORKFLOW({ matrix: '${{ fromJSON(needs.plan.outputs.nodes) }}' }) });
    assert.deepEqual(rows(r), []);
    assert.deepEqual(r.summary.unmeasured, ['ci-job-disabled']);
    assert.equal(r.summary.unmeasuredDetail[0].sha, r.sha);
  });
  test('if-false forms', () => {
    for (const l of ['    if: false', "    if: 'false'", '    if: ${{ false }}', "    if: '${{ false }}'", '      - if: ${{ false && github.event_name == \'push\' }}']) assert.equal(isIfFalse(l), true, l);
    for (const l of ["    if: github.ref == 'refs/heads/main'", '    # if: false', '    if: ${{ !false }}']) assert.equal(isIfFalse(l), false, l);
  });
  test('matrixLosses compares include entries and drops of the whole matrix', () => {
    const a = parseYaml('jobs:\n  t:\n    strategy:\n      matrix:\n        include:\n          - os: linux\n          - os: mac\n');
    const b = parseYaml('jobs:\n  t:\n    strategy:\n      matrix:\n        include:\n          - os: linux\n');
    assert.deepEqual(matrixLosses(a, b).losses, ['t: include -1']);
    assert.deepEqual(matrixLosses(a, parseYaml('jobs:\n  t:\n    runs-on: x\n')).losses, ['t: matrix removed']);
    assert.deepEqual(matrixLosses(a, a).losses, []);
  });
});

describe('threshold-lowered', () => {
  const jest = (n) => `module.exports = { coverageThreshold: { global: { lines: ${n}, branches: 80 } } };\n`;
  test('a jest line threshold lowered flags, med, CWE-693', () => {
    const r = scenario({ 'jest.config.js': jest(90) }, { 'jest.config.js': jest(70) });
    assert.deepEqual(rows(r), [['threshold-lowered', 'jest.config.js', r.sha]]);
    assert.match(r.findings[0].detail, /coverage\.lines 90 -> 70/);
  });
  test('MUTATION: the threshold raised is quiet', () => {
    assert.deepEqual(rows(scenario({ 'jest.config.js': jest(90) }, { 'jest.config.js': jest(95) })), []);
  });
  test('fail_under removed from .coveragerc flags as removed; moved to pyproject.toml in the same commit is quiet', () => {
    const removed = scenario({ '.coveragerc': '[report]\nfail_under = 90\n' }, { '.coveragerc': '[report]\nshow_missing = true\n' });
    assert.deepEqual(rows(removed), [['threshold-lowered', '.coveragerc', removed.sha]]);
    assert.match(removed.findings[0].detail, /coverage\.fail_under 90 -> removed/);
    assert.deepEqual(rows(scenario({ '.coveragerc': '[report]\nfail_under = 90\n' },
      { '.coveragerc': null, 'pyproject.toml': '[tool.coverage.report]\nfail_under = 90\n' })), []);
  });
  test('--cov-fail-under and --check-coverage --lines lowered on a command line flag', () => {
    const pkg = (n) => `{\n  "scripts": {\n    "test": "c8 --check-coverage --lines ${n} node --test"\n  }\n}\n`;
    const c8 = scenario({ 'package.json': pkg(85) }, { 'package.json': pkg(60) });
    assert.deepEqual(rows(c8), [['threshold-lowered', 'package.json', c8.sha]]);
    const wf = (n) => WORKFLOW({ step: ` -- --cov-fail-under=${n}` });
    const py = scenario({ '.github/workflows/ci.yml': wf(90) }, { '.github/workflows/ci.yml': wf(50) });
    assert.deepEqual(rows(py), [['threshold-lowered', '.github/workflows/ci.yml', py.sha]]);
  });
  test('a required approving review count lowered in a settings file flags', () => {
    const s = (n) => `branches:\n  - name: main\n    protection:\n      required_pull_request_reviews:\n        required_approving_review_count: ${n}\n`;
    const r = scenario({ '.github/settings.yml': s(2) }, { '.github/settings.yml': s(1) });
    assert.deepEqual(rows(r), [['threshold-lowered', '.github/settings.yml', r.sha]]);
    assert.deepEqual(rows(scenario({ '.github/settings.yml': s(1) }, { '.github/settings.yml': s(2) })), []);
  });
  test('a "lines:" key outside a coverage config is not a threshold', () => {
    assert.deepEqual(thresholdValues('docs/config.yml', 'lines: 80'), []);
    assert.deepEqual(thresholdValues('.nycrc', '"lines": 80,'), [['coverage.lines', 80]]);
    assert.deepEqual(thresholdValues('pom.xml', '<minimum>0.80</minimum>'), [['jacoco.minimum', 0.8]]);
  });
  test('pairing: a lower partner is lowered, a missing partner is removed, an equal or higher one is quiet', () => {
    const r = [{ key: 'k', value: 90, path: 'a' }, { key: 'k', value: 80, path: 'a' }];
    assert.deepEqual(pairThresholds('s', r, [{ key: 'k', value: 90 }]).map((x) => x.part), ['k 80 -> removed']);
    assert.deepEqual(pairThresholds('s', r, [{ key: 'k', value: 95 }, { key: 'k', value: 70 }]).map((x) => x.part), ['k 80 -> 70']);
    assert.deepEqual(pairThresholds('s', r, [{ key: 'k', value: 90 }, { key: 'k', value: 85 }]), []);
  });
});

describe('could not measure: never clean', () => {
  test('a shallow clone whose boundary falls inside the window is could-not-run with the reason; beyond the window it is measured', () => {
    const r = repo();
    r.commit({ 'test/a.test.js': JS_TEST(['it']) });
    r.commit({ 'src/a.js': 'x\n' });
    r.commit({ 'src/a.js': 'y\n' });
    const clone = tmp('cw-gate-weakening-shallow-');
    rmSync(clone, { recursive: true, force: true });
    const c = spawnSync('git', ['clone', '-q', '--depth', '2', `file://${r.dir}`, clone], { encoding: 'utf8', env: baseEnv() });
    assert.equal(c.status, 0, c.stderr);
    assert.throws(() => scan(clone, {}), (e) => e instanceof CouldNotRun && /shallow clone/.test(e.reason) && /--deepen/.test(e.reason));
    const inside = scan(clone, { CW_GATE_WEAKENING_DEPTH: '1' });
    assert.equal(inside.summary.commitsScanned, 1);
    assert.equal(inside.summary.shallow, true);
    // the CLI: exit 2 with a could-not-run body, and the extractor scores it noscan, never clean
    const cli = spawnSync(process.execPath, [SCANNER, clone], { encoding: 'utf8', env: baseEnv() });
    assert.equal(cli.status, 2);
    const body = JSON.parse(cli.stdout);
    assert.match(body.summary.couldNotRun, /shallow clone/);
    const out = tmp('cw-gate-weakening-report-');
    writeFileSync(join(out, 'gate-weakening.json'), cli.stdout);
    const counted = _gateWeakeningCounts(out, 'gate-weakening.json');
    assert.equal(counted.noscan, true);
    assert.match(counted.noscanReason, /shallow/);
  });

  test('MUTATION: the same history unshallowed is measured', () => {
    const r = repo();
    r.commit({ 'test/a.test.js': JS_TEST(['it']) });
    const del = r.commit({ 'test/a.test.js': null });
    const clone = tmp('cw-gate-weakening-full-');
    rmSync(clone, { recursive: true, force: true });
    assert.equal(spawnSync('git', ['clone', '-q', `file://${r.dir}`, clone], { env: baseEnv() }).status, 0);
    const res = scan(clone, {});
    assert.equal(res.summary.shallow, false);
    assert.deepEqual(rows(res), [['test-file-deleted', 'test/a.test.js', del]]);
  });

  test('no commits is a declared void; the extractor scores it nosrc, never clean', () => {
    const dir = tmp('cw-gate-weakening-empty-');
    git(dir, ['init', '-q', '-b', 'main']);
    const r = scan(dir, {});
    assert.equal(r.summary.commitsScanned, 0);
    assert.match(r.summary.void, /no commits/);
    const out = tmp('cw-gate-weakening-report-');
    writeFileSync(join(out, 'gate-weakening.json'), JSON.stringify(r));
    assert.equal(_gateWeakeningCounts(out, 'gate-weakening.json').nosrc, true);
  });

  test('not a git repository, or a bad depth, is could-not-run', () => {
    assert.throws(() => scan(tmp('cw-gate-weakening-norepo-'), {}), CouldNotRun);
    const r = repo(); r.commit({ 'a.txt': 'a\n' });
    assert.throws(() => scan(r.dir, { CW_GATE_WEAKENING_DEPTH: '0' }), CouldNotRun);
    assert.throws(() => scan(r.dir, { CW_GATE_WEAKENING_DEPTH: 'ten' }), CouldNotRun);
  });

  test('a diff past CW_GATE_WEAKENING_MAX_BYTES is could-not-run, never a partial read', () => {
    const r = repo();
    r.commit({ 'test/a.test.js': JS_TEST(Array(200).fill('it')) });
    r.commit({ 'test/a.test.js': JS_TEST(Array(200).fill('it.skip')) });
    assert.throws(() => scan(r.dir, { CW_GATE_WEAKENING_MAX_BYTES: '4096' }), (e) => e instanceof CouldNotRun && /CW_GATE_WEAKENING_MAX_BYTES/.test(e.reason));
  });

  test('main() writes the could-not-run body and returns 2', () => {
    const writes = [];
    const orig = process.stdout.write; const origErr = process.stderr.write;
    process.stdout.write = (s) => { writes.push(s); return true; };
    process.stderr.write = () => true;
    let code;
    try { code = main(['node', SCANNER, tmp('cw-gate-weakening-norepo-')], {}); } finally { process.stdout.write = orig; process.stderr.write = origErr; }
    assert.equal(code, 2);
    const body = JSON.parse(writes.join(''));
    assert.equal(body.tool, TOOL);
    assert.match(body.summary.couldNotRun, /not a git repository/);
  });
});

describe('report shape', () => {
  test('no subject, body, name or email; identity is rule+path+sha with no line; two runs are byte-identical', () => {
    const r = repo();
    r.commit({ 'test/a.test.js': JS_TEST(['it', 'it']), 'jest.config.js': 'module.exports = { coverageThreshold: { global: { lines: 90 } } };\n' }, 'PRIVATE-SUBJECT-LINE');
    r.commit({ 'test/a.test.js': JS_TEST(['it.skip', 'it']), 'jest.config.js': 'module.exports = { coverageThreshold: { global: { lines: 10 } } };\n' }, 'PRIVATE-SUBJECT-TWO\n\nPRIVATE-BODY');
    const a = JSON.stringify(scan(r.dir, {}));
    const b = JSON.stringify(scan(r.dir, {}));
    assert.equal(a, b);
    for (const s of ['PRIVATE-', 'Zed', 'zed@example.test']) assert.ok(!a.includes(s), s);
    for (const f of JSON.parse(a).findings) {
      assert.deepEqual(Object.keys(f).sort(), ['cwe', 'detail', 'path', 'rule', 'sev', 'sha']);
    }
    const counted = (() => { const out = tmp('cw-gate-weakening-report-'); writeFileSync(join(out, 'g.json'), a); return _gateWeakeningCounts(out, 'g.json'); })();
    assert.equal(counted.total, 2);
    assert.equal(counted.med, 2);
  });

  test('one row per rule, file and commit, its detail joining every part that fired there', () => {
    const r = scenario({ '.github/workflows/ci.yml': WORKFLOW() }, { '.github/workflows/ci.yml': WORKFLOW({ step: ' || true\n        continue-on-error: true' }) });
    assert.equal(r.findings.length, 1);
    assert.match(r.findings[0].detail, /continue-on-error: true \+1, \|\| true \+1/);
  });
});

describe('parsers', () => {
  test('parsePatch keeps a content line that begins --- or +++ as content, and reads quoted paths', () => {
    const text = '\x1eabc1234\n\ndiff --git a/t/x.test.js b/t/x.test.js\nindex 1..2 100644\n--- a/t/x.test.js\n+++ b/t/x.test.js\n@@ -1,2 +1,2 @@\n---- removed\n-two\n+++ added\n+three\n'
      + 'diff --git "a/t/\\303\\251.test.js" "b/t/\\303\\251.test.js"\n--- "a/t/\\303\\251.test.js"\n+++ "b/t/\\303\\251.test.js"\n@@ -0,0 +1 @@\n+x\n';
    const files = parsePatch(text).get('abc1234');
    assert.deepEqual(files.get('t/x.test.js'), { removed: ['--- removed', 'two'], added: ['++ added', 'three'] });
    assert.deepEqual(files.get('t/é.test.js').added, ['x']);
    assert.equal(unquotePath('"a\\tb"'), 'a\tb');
  });
  test('parseNameStatus reads renames with both paths', () => {
    const c = parseNameStatus('\x1eabc1234\x1fdef5678\0\nD\0t/a b.test.js\0R100\0x.txt\0y.txt\0');
    assert.deepEqual(c, [{ sha: 'abc1234', parents: ['def5678'], changes: [{ status: 'D', path: 't/a b.test.js' }, { status: 'R', from: 'x.txt', path: 'y.txt' }] }]);
  });
  test('countTestCases sees the case forms of the listed frameworks', () => {
    for (const l of ["it('x', f)", "test.each([1])('x', f)", 'def test_x(self):', '    @Test', 'func TestX(t *testing.T) {', '#[test]', "  it 'works' do", 'TEST(Suite, Name) {']) assert.equal(countTestCases(l), 1, l);
    assert.equal(countTestCases('// it("x")'), 0);
  });
});
