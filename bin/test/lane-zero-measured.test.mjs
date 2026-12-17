// A lane that measured nothing (semgrep over 0 files, a tracked lockfile osv never read) is a void, never a pass.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scannedCount, main as scannedMain, ZERO_SCANNED, RECORD as SCANNED_RECORD } from '../semgrep-scanned.mjs';
import { scannedFromLog, ledger, main as lockMain, UNMEASURED_LOCK, RECORD as LOCK_RECORD } from '../osv-lockfiles.mjs';
import { classifyReport } from '../commitwork.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = JSON.parse(readFileSync(join(HERE, '..', '..', 'manifests', 'security-baseline.json'), 'utf8'));
const check = (id) => MANIFEST.checks.find((c) => c.id === id);
const T = mkdtempSync(join(tmpdir(), 'cw-zero-measured-'));
test.after(() => rmSync(T, { recursive: true, force: true }));
let n = 0;
const dir = () => { const d = join(T, `d${n++}`); mkdirSync(d, { recursive: true }); return d; };
const quiet = (fn) => { const e = console.error; console.error = () => {}; try { return fn(); } finally { console.error = e; } };
const EMPTY_SARIF = JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'semgrep', rules: [] } }, results: [], invocations: [{ executionSuccessful: true, toolExecutionNotifications: [] }] }] });

describe('semgrep-scanned', () => {
  test('scannedCount reads paths.scanned and says when the document does not', () => {
    assert.deepEqual(scannedCount({ paths: { scanned: [] } }), { scanned: 0, state: 'zero' });
    assert.deepEqual(scannedCount({ paths: { scanned: ['a.js'] } }), { scanned: 1, state: 'scanned' });
    assert.deepEqual(scannedCount({}), { scanned: null, state: 'unreported' });
  });

  test('0 files scanned under a clean exit: the sidecar becomes the declared unmeasured code and sast is noscan', () => {
    const d = dir();
    writeFileSync(join(d, 'semgrep.json'), JSON.stringify({ results: [], paths: { scanned: [] } }));
    writeFileSync(join(d, 'semgrep.sarif'), EMPTY_SARIF);
    writeFileSync(join(d, 'semgrep.sarif.exit'), '0\n');
    quiet(() => scannedMain([join(d, 'semgrep.json'), join(d, 'semgrep.sarif.exit')]));
    assert.equal(readFileSync(join(d, 'semgrep.sarif.exit'), 'utf8').trim(), String(ZERO_SCANNED));
    assert.equal(JSON.parse(readFileSync(join(d, SCANNED_RECORD), 'utf8')).exitBefore, 0);
    const r = classifyReport(check('sast'), d, d);
    assert.equal(r.sev, 'noscan');
    assert.match(r.summary, /scanned 0 files/);
  });

  test('negative control: files scanned, the clean exit stands and sast is ok', () => {
    const d = dir();
    writeFileSync(join(d, 'semgrep.json'), JSON.stringify({ results: [], paths: { scanned: ['a.js', 'b.py'] } }));
    writeFileSync(join(d, 'semgrep.sarif'), EMPTY_SARIF);
    writeFileSync(join(d, 'semgrep.sarif.exit'), '0\n');
    scannedMain([join(d, 'semgrep.json'), join(d, 'semgrep.sarif.exit')]);
    assert.equal(readFileSync(join(d, 'semgrep.sarif.exit'), 'utf8').trim(), '0');
    const r = classifyReport(check('sast'), d, d);
    assert.equal(r.exit.outcome, 'measured');
    assert.doesNotMatch(r.summary, /scanned 0 files/);
  });

  test('a non-zero semgrep exit is left as semgrep wrote it', () => {
    const d = dir();
    writeFileSync(join(d, 'semgrep.json'), JSON.stringify({ results: [], paths: { scanned: [] } }));
    writeFileSync(join(d, 'semgrep.sarif.exit'), '7\n');
    scannedMain([join(d, 'semgrep.json'), join(d, 'semgrep.sarif.exit')]);
    assert.equal(readFileSync(join(d, 'semgrep.sarif.exit'), 'utf8').trim(), '7');
  });

  test('the sast lane runs it after the retry, and declares its code', () => {
    const cmd = check('sast').local[0];
    assert.ok(cmd.indexOf('bin/semgrep-scanned.mjs') > cmd.indexOf('bin/semgrep-retry.mjs'));
    assert.equal(check('sast').report.exitCodes[String(ZERO_SCANNED)].outcome, 'unmeasured');
  });
});

describe('osv-lockfiles', () => {
  const LOG = 'Scanning dir /src\nScanned /src/web/package-lock.json file and found 3 packages\nScanned /src/vendor/x file and found 0 packages\nScanned /src/empty/package-lock.json file and found 0 packages\nScanned /deno-locks/deno-osv-scanner.json file and found 5 packages\n';

  test('scannedFromLog makes paths relative to the mount', () => {
    const m = scannedFromLog(LOG);
    assert.equal(m.get('web/package-lock.json'), 3);
    assert.equal(m.get('empty/package-lock.json'), 0);
  });

  test('ledger: read with packages is scanned; 0 packages, never read, or a deno lock in error are unmeasured; untracked reads are listed', () => {
    const l = ledger({
      tracked: ['web/package-lock.json', 'empty/package-lock.json', 'api/yarn.lock', 'site/deno.lock', 'fn/deno.lock'],
      scanned: new Map([...scannedFromLog(LOG), ['stray/package-lock.json', 9]]),
      deno: { locks: [{ path: 'site/deno.lock', npm: 5, state: 'scanned' }, { path: 'fn/deno.lock', npm: 0, state: 'error' }] },
    });
    assert.deepEqual(Object.fromEntries(l.rows.map((r) => [r.path, r.state])), {
      'web/package-lock.json': 'scanned', 'empty/package-lock.json': 'zero', 'api/yarn.lock': 'unread', 'site/deno.lock': 'scanned', 'fn/deno.lock': 'error',
    });
    assert.deepEqual(l.unmeasured, ['empty/package-lock.json', 'api/yarn.lock', 'fn/deno.lock']);
    assert.deepEqual(l.untrackedRead, ['stray/package-lock.json']);
  });

  function gitRepo(files) {
    const repo = dir();
    const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    git('init', '-q');
    for (const [f, b] of Object.entries(files)) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), b); }
    git('add', '-A'); git('commit', '-qm', 'f');
    return repo;
  }

  test('a tracked lockfile osv never read turns a clean exit into the declared unmeasured code, and deps-osv is noscan', () => {
    const repo = gitRepo({ 'web/package-lock.json': '{}', 'api/yarn.lock': '' });
    const rd = dir();
    writeFileSync(join(rd, 'osv.log'), 'Scanned /src/web/package-lock.json file and found 3 packages\n');
    writeFileSync(join(rd, 'osv.sarif'), JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'osv-scanner', rules: [] } }, results: [], invocations: [{ executionSuccessful: true }] }] }));
    writeFileSync(join(rd, 'osv.sarif.exit'), '0\n');
    quiet(() => lockMain([repo, rd]));
    assert.equal(readFileSync(join(rd, 'osv.sarif.exit'), 'utf8').trim(), String(UNMEASURED_LOCK));
    assert.deepEqual(JSON.parse(readFileSync(join(rd, LOCK_RECORD), 'utf8')).unmeasured, ['api/yarn.lock']);
    assert.equal(classifyReport(check('deps-osv'), rd, repo).sev, 'noscan');
  });

  test('negative control: every tracked lockfile read with packages leaves the exit alone', () => {
    const repo = gitRepo({ 'web/package-lock.json': '{}' });
    const rd = dir();
    writeFileSync(join(rd, 'osv.log'), 'Scanned /src/web/package-lock.json file and found 3 packages\n');
    writeFileSync(join(rd, 'osv.sarif.exit'), '0\n');
    quiet(() => lockMain([repo, rd]));
    assert.equal(readFileSync(join(rd, 'osv.sarif.exit'), 'utf8').trim(), '0');
    assert.deepEqual(JSON.parse(readFileSync(join(rd, LOCK_RECORD), 'utf8')).unmeasured, []);
  });

  test('an osv exit that is already unmeasured (128) is not rewritten', () => {
    const repo = gitRepo({ 'api/yarn.lock': '' });
    const rd = dir();
    writeFileSync(join(rd, 'osv.log'), 'No package sources found\n');
    writeFileSync(join(rd, 'osv.sarif.exit'), '128\n');
    quiet(() => lockMain([repo, rd]));
    assert.equal(readFileSync(join(rd, 'osv.sarif.exit'), 'utf8').trim(), '128');
  });
});
