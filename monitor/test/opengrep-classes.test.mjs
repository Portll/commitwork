// manifests/opengrep-classes/ holds pattern and taint rules that only the sast-opengrep lane loads:
// a security control that does nothing, a stand-in left in shipped code, and a response that
// carries more than the caller should see. The fixtures carry the same annotations as
// fixtures/semgrep-classes: a `ruleid:` line says the next code line must match, an `ok:` line says
// it must not, and a `mutation:` line marks the fixed twin of a flagged case. Both directions are
// asserted, because a rule that stops firing reads exactly like clean code.
//
// The structural tests always run. The fixture run SHELLS OUT to opengrep (never semgrep) and is
// skipped, by name and with its reason, when opengrep is absent.
//
// env, read at call time: CW_OPENGREP_CLASSES (the rule directory), CW_OPENGREP_CLASSES_FIXTURES
//   (the fixture directory), CW_BASELINE_MANIFEST (the manifest whose sast-opengrep command loads it)
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdtempSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const RULES = () => process.env.CW_OPENGREP_CLASSES || join(ROOT, 'manifests', 'opengrep-classes');
const FIXTURES = () => process.env.CW_OPENGREP_CLASSES_FIXTURES || join(ROOT, 'fixtures', 'opengrep-classes');
const MANIFEST = () => process.env.CW_BASELINE_MANIFEST || join(ROOT, 'manifests', 'security-baseline.json');
const PACK_ARG = '--config "$CW_ROOT/manifests/opengrep-classes"';

const opengrepPresent = () => spawnSync('opengrep', ['--version'], { encoding: 'utf8', timeout: 60_000 }).status === 0;
const ruleFiles = (dir) => readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => join(dir, f));
const ruleIds = (src) => [...src.matchAll(/^\s*-\s*id:\s*(\S+)/gm)].map((m) => m[1]);
const count = (src, re) => [...src.matchAll(re)].length;

/** {want, deny, mutated}: `file:line:rule` keys from the annotations, each bound to the next code line. */
export function annotations(dir) {
  const want = new Set(); const deny = new Set(); const mutated = new Set();
  for (const f of readdirSync(dir)) {
    const lines = readFileSync(join(dir, f), 'utf8').split('\n');
    lines.forEach((l, i) => {
      const mut = l.match(/(?:\/\/|#)\s*mutation:\s*(\S+)/);
      if (mut) mutated.add(mut[1]);
      const m = l.match(/(?:\/\/|#)\s*(ruleid|ok):\s*(.+)$/);
      if (!m) return;
      let t = i + 1;
      while (t < lines.length && /^\s*(?:\/\/|#)/.test(lines[t])) t++;
      for (const id of m[2].split(',').map((s) => s.trim()).filter(Boolean)) (m[1] === 'ruleid' ? want : deny).add(`${f}:${t + 1}:${id}`);
    });
  }
  return { want, deny, mutated };
}

function opengrepCommand() {
  const check = JSON.parse(readFileSync(MANIFEST(), 'utf8')).checks.find((c) => c.id === 'sast-opengrep');
  assert.ok(check, 'sast-opengrep is not in the manifest');
  return check;
}

describe('opengrep class rules', () => {
  // Opengrep 1.30 reads a rule file in the locale's encoding. Under LANG=C (cron, launchd, a bare
  // container) one byte above 0x7f is a UnicodeDecodeError that fails every config, so the whole
  // sast-opengrep lane reads unmeasured. Measured 2026-12-18 with the pinned v1.30.0 binary.
  test('every rule file is plain ASCII, so a C locale can load it', () => {
    for (const f of ruleFiles(RULES())) {
      const bad = readFileSync(f, 'latin1').split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /[^\x00-\x7f]/.test(l));
      assert.deepEqual(bad.map(([n]) => n), [], `${basename(f)}: a byte above 0x7f on these lines stops opengrep loading the pack under LANG=C`);
    }
  });

  test('every rule names a class, a CWE and a confidence, stays at WARNING or below, and runs on the free engine', () => {
    assert.ok(existsSync(RULES()), `${RULES()} is missing; the sast-opengrep lane points at it`);
    const ids = [];
    for (const f of ruleFiles(RULES())) {
      const src = readFileSync(f, 'utf8');
      assert.doesNotMatch(src, /^\s*interfile:\s*true/m, `${basename(f)}: cross-file taint is not available to opengrep`);
      assert.doesNotMatch(src, /^\s*-?\s*metavariable-name:/m, `${basename(f)}: metavariable-name needs the Pro engine`);
      // Opengrep has never been run against a top-level key other than rules; shared lists are YAML anchors.
      assert.doesNotMatch(src, /^(?!rules:|#|\s|$)/m, `${basename(f)}: the only top-level key is rules`);
      const own = ruleIds(src);
      assert.ok(own.length > 0, `${basename(f)} declares no rules`);
      assert.equal(count(src, /^\s*class:\s*\S+/gm), own.length, `${basename(f)}: every rule names the class it covers`);
      assert.equal(count(src, /^\s*cwe:\s*\[\s*"CWE-\d+/gm), own.length, `${basename(f)}: every rule names its CWE`);
      assert.equal(count(src, /^\s*confidence:\s*(?:LOW|MEDIUM)\s*$/gm), own.length, `${basename(f)}: every rule says how far a name-and-shape match can be trusted`);
      assert.equal(count(src, /^\s*severity:\s*(?:WARNING|INFO)\s*$/gm), own.length, `${basename(f)}: these are review prompts, never ERROR`);
      for (const id of own) assert.match(id, /^cw-[a-z0-9-]+$/, `${id}: a rule id with a dot would lose its tail in the SARIF reader`);
      ids.push(...own);
    }
    assert.equal(new Set(ids).size, ids.length, 'two rules share an id');
    const semgrepIds = new Set(ruleFiles(join(ROOT, 'manifests', 'semgrep-classes')).flatMap((f) => ruleIds(readFileSync(f, 'utf8'))));
    assert.deepEqual(ids.filter((id) => semgrepIds.has(id)), [], 'an opengrep class rule reuses a semgrep class rule id');
  });

  test('every rule has a fixture case both ways and a mutation pair', () => {
    const { want, deny, mutated } = annotations(FIXTURES());
    const ids = ruleFiles(RULES()).flatMap((f) => ruleIds(readFileSync(f, 'utf8')));
    for (const id of ids) {
      assert.ok([...want].some((k) => k.endsWith(`:${id}`)), `${id} has no ruleid fixture, so nothing proves it fires`);
      assert.ok([...deny].some((k) => k.endsWith(`:${id}`)), `${id} has no ok fixture, so nothing proves it stays quiet`);
      assert.ok(mutated.has(id), `${id} has no mutation pair, so nothing proves the fix silences it`);
    }
    const known = new Set(ids);
    const stray = [...want, ...deny].map((k) => k.split(':').pop()).filter((id) => !known.has(id));
    assert.deepEqual([...new Set(stray)], [], 'fixtures annotate rule ids no pack declares');
  });

  test('sast-opengrep loads the pack in its scan and in its timeout retry, and only there', () => {
    const check = opengrepCommand();
    const cmd = check.local.join('\n');
    assert.equal(cmd.split(PACK_ARG).length - 1, 2, 'the pack must be named once in the scan and once in the retry');
    const [scan, retry] = cmd.split('bin/semgrep-retry.mjs');
    assert.ok(scan.includes(PACK_ARG) && scan.indexOf(PACK_ARG) < scan.indexOf('--json-output'), 'the main scan does not load the pack');
    assert.ok(retry && retry.split(' -- ')[1]?.includes(PACK_ARG), 'the retry re-runs timed-out files without the pack, so they would lose its rules');
    const sast = JSON.parse(readFileSync(MANIFEST(), 'utf8')).checks.find((c) => c.id === 'sast');
    assert.ok(sast && !sast.local.join('\n').includes('opengrep-classes'), 'the Semgrep lane must not load the opengrep pack');
  });

  test('a pack that fails to load is recorded as unmeasured, never as a clean scan', () => {
    const codes = opengrepCommand().report.exitCodes;
    for (const code of ['2', '4', '7']) {
      assert.equal(codes[code]?.outcome, 'unmeasured', `exit ${code} (an invalid rule or pack) must read unmeasured`);
    }
  });

  test('the fixtures match exactly: no annotated case missed, none matched against its annotation, nothing unannotated', (t) => {
    if (!opengrepPresent()) {
      t.skip('SKIPPED (not a silent pass): opengrep is not installed on this machine, so the opengrep class rules were NOT exercised here');
      return;
    }
    // A copy outside fixtures/, so rules that exclude test and fixture paths still read it.
    const root = mkdtempSync(join(tmpdir(), 'cw-opengrep-classes-'));
    try {
      cpSync(FIXTURES(), join(root, 'cases'), { recursive: true });
      const out = join(root, 'out.json');
      const r = spawnSync('opengrep', ['scan', '--quiet', '--json-output', out, '--config', RULES(), join(root, 'cases')],
        { cwd: root, encoding: 'utf8', timeout: 600_000 });
      assert.equal(r.status, 0, `opengrep exited ${r.status}: ${(r.stderr || '').slice(-400)}`);
      assert.ok(existsSync(out), `opengrep wrote no output: ${(r.stderr || '').slice(0, 400)}`);
      const j = JSON.parse(readFileSync(out, 'utf8'));
      assert.deepEqual((j.errors || []).map((e) => e.message), [], 'opengrep reported errors over the fixtures');
      const got = new Set(j.results.map((x) => `${basename(x.path)}:${x.start.line}:${x.check_id.split('.').pop()}`));
      const { want, deny } = annotations(FIXTURES());
      assert.deepEqual([...want].filter((k) => !got.has(k)), [], 'annotated ruleid cases the rules missed');
      assert.deepEqual([...deny].filter((k) => got.has(k)), [], 'annotated ok cases the rules matched');
      assert.deepEqual([...got].filter((k) => !want.has(k) && !deny.has(k)), [], 'matches with no annotation either way');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
