// An Opengrep lane runs under a UTF-8 locale. Opengrep 1.30.0 reads the scanned repository's own
// .semgrepignore as ASCII when the locale is not UTF-8 and exits 2 on the first other byte, so the
// repository could void its SAST lane wherever no locale is set (launchd, cron, a minimal container).
//
// The last test SHELLS OUT to opengrep through the runner and is skipped, by name and with its
// reason, when it is absent.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { laneEnv, laneLocaleEnv } from '../lib/scanner-env.mjs';

const CW = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(CW, 'bin', 'commitwork.mjs');
const opengrep = { id: 'x', requires: { tools: ['opengrep'] } };
const linux = { platform: 'linux' };
const FIXED = { LC_ALL: 'C.UTF-8' };

describe('laneLocaleEnv', () => {
  test('no locale, an empty one and one that is not UTF-8 are each corrected', () => {
    for (const env of [{}, { LC_ALL: '' }, { LC_ALL: '', LC_CTYPE: '', LANG: '' }, { LC_ALL: 'C' }, { LC_ALL: 'POSIX' }, { LANG: 'C' }, { LANG: 'en_US.ISO-8859-1' }, { LC_CTYPE: 'en_US' }]) {
      assert.deepEqual(laneLocaleEnv(opengrep, env, linux), FIXED, JSON.stringify(env));
    }
  });

  test('an LC_ALL that names UTF-8 is the operator\'s and is left alone', () => {
    for (const LC_ALL of ['en_AU.UTF-8', 'de_DE.utf8', 'C.UTF-8', 'ca_ES.UTF-8@valencia']) {
      assert.deepEqual(laneLocaleEnv(opengrep, { LC_ALL, LC_CTYPE: 'C', LANG: 'C' }, linux), {}, LC_ALL);
    }
  });

  test('on Linux a UTF-8 name in LANG or LC_CTYPE is not trusted, because the host may not have that locale', () => {
    for (const env of [{ LANG: 'en_US.UTF-8' }, { LC_CTYPE: 'UTF-8' }, { LC_ALL: '', LANG: 'fr_FR.UTF-8' }, { LC_ALL: 'C', LC_CTYPE: 'C.UTF-8', LANG: 'C.UTF-8' }]) {
      assert.deepEqual(laneLocaleEnv(opengrep, env, linux), FIXED, JSON.stringify(env));
    }
  });

  test('macOS gets a locale it ships unless the one in effect, LC_ALL then LC_CTYPE then LANG, names UTF-8', () => {
    const mac = { platform: 'darwin' };
    for (const env of [{}, { LC_ALL: '' }, { LC_ALL: 'C', LANG: 'en_AU.UTF-8' }, { LC_CTYPE: 'C', LANG: 'en_AU.UTF-8' }]) {
      assert.deepEqual(laneLocaleEnv(opengrep, env, mac), { LC_ALL: 'en_US.UTF-8' }, JSON.stringify(env));
    }
    for (const env of [{ LANG: 'en_AU.UTF-8' }, { LC_CTYPE: 'UTF-8', LANG: 'C' }, { LC_ALL: 'en_AU.UTF-8', LC_CTYPE: 'C' }]) {
      assert.deepEqual(laneLocaleEnv(opengrep, env, mac), {}, JSON.stringify(env));
    }
  });

  test('Windows, whose encoding is the code page, gets none', () => {
    assert.deepEqual(laneLocaleEnv(opengrep, {}, { platform: 'win32' }), {});
  });

  test('a lane without opengrep keeps the locale it was given, whatever that is', () => {
    for (const check of [null, {}, { requires: { tools: ['semgrep'] } }, { requires: { tools: ['bandit'] } }]) assert.deepEqual(laneLocaleEnv(check, {}, linux), {});
    assert.equal(laneEnv({ id: 'y', requires: { tools: ['semgrep'] } }, { LC_ALL: 'C' }).LC_ALL, 'C');
  });
});

const skipWindows = process.platform === 'win32' ? 'Windows: the lane gets no locale there' : false;

describe('laneEnv carries it', { skip: skipWindows }, () => {
  const utf8 = (check) => /\.UTF-8$/.test(laneEnv(check, { PATH: '/bin', LC_ALL: 'C' }).LC_ALL);

  test('to a lane on the denylist env and to one on the allowlist env', () => {
    assert.ok(utf8(opengrep));
    assert.ok(utf8({ ...opengrep, executesRepoCode: true }));
    assert.ok(utf8({ id: 'n', requires: { tools: ['npx', 'opengrep'] } }));
  });

  test('to every baseline check whose command runs opengrep, and none of them sets its own', () => {
    const runs = JSON.parse(readFileSync(join(CW, 'manifests', 'security-baseline.json'), 'utf8')).checks
      .filter((c) => (c.local || []).some((l) => /(?:^|[\s;&|(])opengrep\s/.test(l)));
    assert.ok(runs.some((c) => c.id === 'sast-opengrep') && runs.some((c) => c.id === 'lint-resource-lifetime'), `the filter missed a known lane: ${runs.map((c) => c.id)}`);
    for (const c of runs) {
      assert.ok(utf8(c), `${c.id} runs opengrep without declaring it, so it gets no UTF-8 locale`);
      assert.ok(!c.local.some((l) => /\bLC_ALL=/.test(l)), `${c.id} repeats in its command what the runner sets`);
    }
  });
});

// ── through the runner ──────────────────────────────────────────────────────────────────────────
const T = realpathSync(mkdtempSync(join(tmpdir(), 'cw-lane-locale-')));
after(() => rmSync(T, { recursive: true, force: true }));
let n = 0;
const scratch = (name) => { const d = join(T, `${name}${n++}`); mkdirSync(d); return d; };

/** Runs the CLI with no locale but the one given. */
function commitwork(args, { locale = {}, reports, path = process.env.PATH }) {
  const { LC_ALL, LC_CTYPE, LANG, ...rest } = process.env;
  const env = { ...rest, ...locale, PATH: path, CW_REPORT_DIR: reports, CW_SKIP_SETUP: '1', CW_ASSERT_TREE: '0', CW_SELF_SWEEP: '0',
    CW_SANDBOX: 'off', CW_LANE_REUSE: 'off', CW_PERF_FEEDBACK: join(T, 'perf.jsonl'), FORCE_COLOR: '0' };
  return spawnSync(process.execPath, [CLI, ...args], { cwd: T, env, encoding: 'utf8', timeout: 600_000 });
}

test('the lane and the retry it starts both run opengrep under UTF-8, on the run path and the scan path', { skip: skipWindows }, () => {
  // a stand-in that records the locale it was started with
  const bin = scratch('bin');
  const seen = join(T, 'seen');
  writeFileSync(join(bin, 'opengrep'), `#!/bin/sh\n[ "$1" = scan ] && echo "$2 \${LC_ALL-unset}" >> "${seen}"\nexit 0\n`, { mode: 0o755 });
  const root = scratch('root');
  const repo = join(root, 'repo'); mkdirSync(repo);
  spawnSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'a.js'), 'x\n');
  const main = join(T, 'main.sarif');
  writeFileSync(main, JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'Opengrep OSS' } }, results: [],
    invocations: [{ executionSuccessful: true, toolExecutionNotifications: [{ descriptor: { id: 'Timeout' }, level: 'warning', message: { text: 'Timeout when running r on a.js:\n ' } }] }] }] }));
  const manifest = join(T, 'm.json');
  writeFileSync(manifest, JSON.stringify({ repo: 'fixture', checks: [{ id: 'grep', egress: 'none', groups: ['all'], requires: { tools: ['opengrep'] }, report: { file: 'x.sarif', format: 'sarif' },
    local: [`opengrep scan main; cp "${main}" "$CW_REPORT_DIR/x.sarif"; "${process.execPath}" "${join(CW, 'bin', 'semgrep-retry.mjs')}" "$CW_REPORT_DIR/x.sarif" --bin opengrep -- retry`] }] }));
  const want = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const path = `${bin}${delimiter}${process.env.PATH}`;
  for (const [args, locale] of [
    [['run', 'all', '--manifest', manifest, '--repo', repo], {}],
    [['run', 'all', '--manifest', manifest, '--repo', repo], { LC_ALL: 'C' }],
    [['scan', '--manifest', manifest, '--root', root, '--out', scratch('out')], {}],
  ]) {
    rmSync(seen, { force: true });
    const r = commitwork(args, { locale, reports: scratch('reports'), path });
    let got;
    try { got = readFileSync(seen, 'utf8').trim().split('\n'); } catch (e) { assert.fail(`opengrep was never started (${e.message}):\n${r.stdout}${r.stderr}`); }
    assert.deepEqual(got, [`main ${want}`, `retry ${want}`], `${args[0]} ${JSON.stringify(locale)}`);
  }
});

test('the real opengrep scans a repository whose .semgrepignore is not ASCII, with no usable locale', { timeout: 600_000 }, (t) => {
  if (spawnSync('opengrep', ['--version'], { encoding: 'utf8', timeout: 60_000 }).status !== 0) {
    t.skip('SKIPPED (not a silent pass): opengrep is not installed on this machine, so a non-ASCII .semgrepignore was NOT scanned here');
    return;
  }
  const repo = scratch('repo');
  writeFileSync(join(repo, '.semgrepignore'), '# café\nskipped.py\n');
  const leak = 'def read(p):\n    f = open(p)\n    data = f.read()\n    return data\n';
  for (const f of ['kept.py', 'skipped.py']) writeFileSync(join(repo, f), leak);
  // xx_XX is installed nowhere; macOS keeps a UTF-8 name it is given, so it is not asked there
  const named = process.platform === 'linux' ? [{ LANG: 'en_US.UTF-8' }, { LANG: 'xx_XX.UTF-8' }, { LC_CTYPE: 'UTF-8' }] : [];
  for (const locale of [{}, { LC_ALL: '' }, { LC_ALL: 'C' }, ...named]) {
    const reports = scratch('reports');
    const r = commitwork(['run', 'lint-resource-lifetime', '--manifest', 'security-baseline', '--repo', repo], { locale, reports });
    const read = (f) => { try { return readFileSync(join(reports, f), 'utf8'); } catch (e) { return `${f}: ${e.code}`; } };
    assert.equal(read('lifetime.sarif.exit').trim(), '0', `${JSON.stringify(locale)}: opengrep did not complete\n${read('lifetime.log').slice(-800)}\n${r.stdout}${r.stderr}`);
    const files = JSON.parse(read('lifetime.sarif')).runs[0].results.map((x) => x.locations[0].physicalLocation.artifactLocation.uri);
    assert.deepEqual([...new Set(files)], ['kept.py'], `${JSON.stringify(locale)}: the ignore file was not honoured`);
  }
});
