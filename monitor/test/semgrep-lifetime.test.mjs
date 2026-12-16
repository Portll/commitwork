// manifests/semgrep-lifetime/ holds the resource-lifetime rules the lint-resource-lifetime check runs
// through Opengrep. The fixtures carry semgrep-style annotations, as the class rules' do: a `ruleid:`
// line says the next code line must match, an `ok:` line that it must not.
//
// The fixture run SHELLS OUT to opengrep and is skipped, by name and with its reason, when it is
// absent. It fails on any rule error, because an engine that cannot parse a rule reports nothing for
// it and exits normally: that is how a Java rule written for Semgrep covered no Java at all.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _sarifDetail, lifetimeSev } from '../extractors.mjs';
import { laneLocaleEnv } from '../../bin/lib/scanner-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RULES = () => process.env.CW_SEMGREP_LIFETIME || join(ROOT, 'manifests', 'semgrep-lifetime');
const FIXTURES = () => process.env.CW_SEMGREP_LIFETIME_FIXTURES || join(ROOT, 'fixtures', 'semgrep-lifetime');
const BASELINE = () => JSON.parse(readFileSync(join(ROOT, 'manifests', 'security-baseline.json'), 'utf8')).checks;

const opengrepPresent = () => spawnSync('opengrep', ['--version'], { encoding: 'utf8' }).status === 0;
const source = () => readdirSync(RULES()).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(join(RULES(), f), 'utf8')).join('\n');
const ruleIds = (src) => [...src.matchAll(/^\s*-\s*id:\s*(\S+)/gm)].map((m) => m[1]);

/** {want, deny}: `file:line:rule` keys from the annotations, each bound to the next code line. */
function annotations(dir) {
  const want = new Set(); const deny = new Set();
  for (const f of readdirSync(dir)) {
    const lines = readFileSync(join(dir, f), 'utf8').split('\n');
    lines.forEach((l, i) => {
      const m = l.match(/(?:\/\/|#)\s*(ruleid|ok):\s*(.+)$/);
      if (!m) return;
      let t = i + 1;
      while (t < lines.length && /^\s*(?:\/\/|#)/.test(lines[t])) t++;
      for (const id of m[2].split(',').map((s) => s.trim()).filter(Boolean)) (m[1] === 'ruleid' ? want : deny).add(`${f}:${t + 1}:${id}`);
    });
  }
  return { want, deny };
}

describe('resource-lifetime rules', () => {
  test('every rule is a low-severity correctness rule with a class and a CWE, and has a fixture case both ways', () => {
    const src = source();
    const ids = ruleIds(src);
    assert.ok(ids.length > 0, 'no rules declared');
    assert.equal(new Set(ids).size, ids.length, 'two rules share an id');
    for (const [what, re] of [['severity INFO', /^\s*severity:\s*INFO$/gm], ['category correctness', /category:\s*correctness/g], ['a class', /\bclass:\s*[a-z-]+/g], ['a CWE', /\bcwe:\s*\["CWE-\d+/g]]) {
      assert.equal([...src.matchAll(re)].length, ids.length, `every rule declares ${what}`);
    }
    // Opengrep 2.0 and 2.1 reject a YAML alias that 1.x resolves, and drop the rule that holds it.
    assert.doesNotMatch(src, /^[^#\n]*(?::|-|,|\{|\[)\s*[&*][A-Za-z]\w*(?=\s|$)/m, 'a YAML anchor or alias is not read by every supported Opengrep');
    const { want, deny } = annotations(FIXTURES());
    for (const id of ids) {
      assert.ok([...want].some((k) => k.endsWith(`:${id}`)), `${id} has no ruleid fixture, so nothing proves it fires`);
      assert.ok([...deny].some((k) => k.endsWith(`:${id}`)), `${id} has no ok fixture, so nothing proves it stays quiet`);
    }
  });

  test('the fixtures match exactly, and the engine can read every rule', { timeout: 600_000 }, (t) => {
    if (!opengrepPresent()) {
      t.skip('SKIPPED (not a silent pass): opengrep is not installed on this machine, so the lifetime rules were NOT exercised here');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'cw-lifetime-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = join(dir, 'out.json');
    const r = spawnSync('opengrep', ['scan', '--quiet', '--disable-version-check', '--json', '--output', out, '--config', RULES(), FIXTURES()], {
      encoding: 'utf8', timeout: 600_000,
      env: { ...process.env, ...laneLocaleEnv({ requires: { tools: ['opengrep'] } }, process.env) }, // the locale the runner gives the lane
    });
    assert.ok(existsSync(out), `opengrep wrote no output (exit ${r.status}): ${(r.stderr || '').slice(0, 400)}`);
    const j = JSON.parse(readFileSync(out, 'utf8'));
    assert.deepEqual((j.errors || []).map((e) => e.message), [], 'opengrep reported errors over the rules or the fixtures');
    const got = new Set(j.results.map((x) => `${basename(x.path)}:${x.start.line}:${x.check_id.split('.').pop()}`));
    const { want, deny } = annotations(FIXTURES());
    assert.deepEqual([...want].filter((k) => !got.has(k)), [], 'annotated ruleid cases the rules missed');
    assert.deepEqual([...deny].filter((k) => got.has(k)), [], 'annotated ok cases the rules matched');
    assert.deepEqual([...got].filter((k) => !want.has(k) && !deny.has(k)), [], 'matches with no annotation either way');
  });
});

describe('the lint-resource-lifetime check', () => {
  test('no security check loads the lifetime rules, and this check loads nothing else', () => {
    const loads = BASELINE().filter((c) => (c.local || []).some((l) => l.includes('semgrep-lifetime'))).map((c) => c.id);
    assert.deepEqual(loads, ['lint-resource-lifetime']);
    const configs = BASELINE().find((c) => c.id === 'lint-resource-lifetime').local.join(' ').match(/--config \S+/g);
    assert.deepEqual(configs, ['--config "$CW_ROOT/manifests/semgrep-lifetime"']);
  });

  test('a rule whose match is a question is undetermined: kept as a row, outside the total and every severity', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-lifetime-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const id = (r) => `home.x.manifests.semgrep-lifetime.${r}`;
    const leak = id('cw-acquire-never-released-csharp'); const ask = id('cw-subscription-lifetime-unknown-csharp');
    const at = (ruleId, uri, startLine) => ({ ruleId, message: { text: ruleId }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }] });
    writeFileSync(join(dir, 'lifetime.sarif'), JSON.stringify({ version: '2.1.0', runs: [{
      tool: { driver: { name: 'Opengrep OSS', rules: [leak, ask].map((r) => ({ id: r, defaultConfiguration: { level: 'note' } })) } },
      invocations: [{ executionSuccessful: true }],
      results: [at(leak, 'src/a.cs', 3), at(ask, 'src/b.cs', 5), at(ask, 'src/c.cs', 7)],
    }] }));
    const c = _sarifDetail(dir, 'lifetime.sarif', 'lintLifetime', null, lifetimeSev);
    assert.deepEqual([c.crit, c.high, c.med, c.low, c.total, c.undetermined], [0, 0, 0, 1, 1, 2]);
    const rows = Object.values(c).find((v) => Array.isArray(v) && v.length === 3) || c.detail?.rows || c.rows;
    assert.ok(rows, `no row list in ${Object.keys(c).join(', ')}`);
    assert.deepEqual(rows.map((x) => [x.file, x.sev]), [['src/a.cs', 'low'], ['src/b.cs', ''], ['src/c.cs', '']]);
  });

  test('without a regrade the counts carry no undetermined field, so no other SARIF lane changes shape', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-lifetime-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'x.sarif'), JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 't', rules: [{ id: 'r' }] } },
      results: [{ ruleId: 'r', level: 'warning', message: { text: 'm' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.py' }, region: { startLine: 1 } } }] }] }] }));
    const c = _sarifDetail(dir, 'x.sarif', 'lintPython');
    assert.equal(c.med, 1);
    assert.equal(c.total, 1);
    assert.ok(!('undetermined' in c));
  });
});
