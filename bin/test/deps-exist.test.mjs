// bin/test/deps-exist.test.mjs — deps-exist: does every dependency the tree names exist in its
// public registry? Every registry here is a stub (an injected fetch, or a file:// directory); no
// test opens a connection. Package names are invented under a cw-fixture- prefix.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scan, RULES, RULE_SEV, RULE_CWE, npmrcRouting, pep508, parseRequirements, parseCargoToml, parseCargoLock, parsePyproject } from '../deps-exist.mjs';
import { canonPep440, unaskable } from '../lib/registry-exist.mjs';
import { parseRuleCounts } from '../lib/report-parsers/sast-lint.mjs';
import { _depsExistCounts } from '../../monitor/extractors/supply-chain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCANNER = resolve(HERE, '..', 'deps-exist.mjs');
const NOW = '2026-12-17T00:00:00.000Z';
const hoursAgo = (h) => new Date(Date.parse(NOW) - h * 3600_000).toISOString();
const OLD = '2024-01-01T00:00:00.000Z';

const ENV_KEYS = ['CW_NOW', 'CW_DEPS_EXIST_MIN_AGE_HOURS', 'CW_DEPS_EXIST_OFFLINE', 'CW_DEPS_EXIST_TIMEOUT_MS', 'CW_DEPS_EXIST_NPM_URL', 'CW_DEPS_EXIST_PYPI_URL', 'CW_DEPS_EXIST_CRATES_URL', 'CW_DEPS_EXIST_ROOT', 'CW_DEPS_EXIST_MAX_LOOKUPS', 'CW_DEPS_EXIST_CONCURRENCY'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function env(vars = {}) {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.CW_NOW = NOW;
  Object.assign(process.env, vars);
}
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'cw-deps-exist-'));
  for (const [rel, body] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return root;
}

// A stub registry: a map from URL path (after the default base) to a JSON body, a status, or a
// function. Records every request it sees.
function registry(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${u.host}${u.pathname}`;
    calls.push({ key, method: init.method || 'GET', accept: init.headers?.accept || '' });
    const r = routes[key];
    if (typeof r === 'function') return r(init);
    if (r === undefined) return new Response('{"error":"Not found"}', { status: 404 });
    if (typeof r === 'number') return new Response('{}', { status: r });
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

const npmDoc = (versions, { modified = OLD, time = null } = {}) => ({
  name: 'x', modified, 'dist-tags': { latest: Object.keys(versions).pop() }, versions,
  ...(time ? { time } : {}),
});
const v = (...list) => Object.fromEntries(list.map((x) => [x, { version: x }]));

const findingsOf = (r) => r.report.findings.map((f) => `${f.rule} ${f.path} ${f.ecosystem} ${f.package}${f.version ? `@${f.version}` : ''}`);

describe('rule table', () => {
  test('three rules, each with a CWE and a severity, in the [rule, cwe, sev] shape', () => {
    assert.deepEqual(RULES.map(([r]) => r), ['dep-not-in-registry', 'dep-version-unpublished', 'dep-version-very-new']);
    assert.equal(RULE_SEV['dep-not-in-registry'], 'high');
    assert.equal(RULE_SEV['dep-version-unpublished'], 'high');
    assert.equal(RULE_SEV['dep-version-very-new'], 'low');
    for (const [, cwe] of RULES) assert.equal(cwe, 'CWE-1357');
    assert.equal(RULE_CWE['dep-not-in-registry'], 'CWE-1357');
  });
});

describe('dep-not-in-registry', () => {
  const pkg = (dep) => ({ 'package.json': { name: 'app', dependencies: { [dep]: '^1.0.0', 'cw-fixture-real': '^2.0.0' } } });
  const reg = () => registry({ 'registry.npmjs.org/cw-fixture-real': npmDoc(v('2.0.0')) });

  test('flags a declared npm name the registry answers 404 for', async () => {
    env();
    const r = await scan(tree(pkg('cw-fixture-invented')), reg());
    assert.deepEqual(findingsOf(r), ['dep-not-in-registry package.json npm cw-fixture-invented']);
    const f = r.report.findings[0];
    assert.equal(f.sev, 'high'); assert.equal(f.cwe, 'CWE-1357'); assert.equal(f.version, '');
    assert.equal(f.line, undefined, 'identity carries no line number');
    assert.equal(r.report.summary.filesScanned, 1);
    assert.equal(r.report.summary.partial, undefined);
  });

  test('quiet when every name exists', async () => {
    env();
    const r = await scan(tree({ 'package.json': { dependencies: { 'cw-fixture-real': '^2.0.0' } } }), reg());
    assert.deepEqual(r.report.findings, []);
    assert.equal(r.report.summary.filesScanned, 1);
    assert.equal(r.report.summary.packagesChecked, 1);
  });

  test('mutation: renaming the invented dependency to the real one clears the finding', async () => {
    env();
    const flagged = await scan(tree(pkg('cw-fixture-invented')), reg());
    assert.equal(flagged.report.findings.length, 1);
    const fixed = await scan(tree({ 'package.json': { name: 'app', dependencies: { 'cw-fixture-real': '^2.0.0' } } }), reg());
    assert.equal(fixed.report.findings.length, 0);
  });

  test('PyPI and crates.io names: a 404 for the name is a finding, the existing name is not', async () => {
    env();
    const { fetchImpl } = registry({
      'pypi.org/pypi/cw-fixture-real/json': { info: {}, releases: {} },
      'crates.io/api/v1/crates/cw_fixture_real': { crate: { name: 'cw_fixture_real' } },
    });
    const root = tree({
      'requirements.txt': 'cw_fixture_real>=1\ncw-fixture-imagined>=0.1\n',
      'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\ncw_fixture_real = "1"\ncw_fixture_dreamt = { version = "0.3", features = ["x"] }\n',
    });
    const r = await scan(root, { fetchImpl });
    assert.deepEqual(findingsOf(r), [
      'dep-not-in-registry Cargo.toml crates cw_fixture_dreamt',
      'dep-not-in-registry requirements.txt pypi cw-fixture-imagined',
    ]);
  });

  test('a pinned PyPI version whose project is 404 is dep-not-in-registry, not unpublished', async () => {
    env();
    const r = await scan(tree({ 'requirements.txt': 'cw-fixture-ghost==1.2.3\n' }), registry({}));
    assert.deepEqual(findingsOf(r), ['dep-not-in-registry requirements.txt pypi cw-fixture-ghost@1.2.3']);
  });
});

describe('dep-version-unpublished', () => {
  const lock = (ver) => ({
    'package.json': { name: 'app', dependencies: { 'cw-fixture-lib': '^1.0.0' } },
    'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/cw-fixture-lib': { version: ver, resolved: `https://registry.npmjs.org/cw-fixture-lib/-/cw-fixture-lib-${ver}.tgz`, integrity: 'sha512-x' } } },
  });
  const reg = () => registry({ 'registry.npmjs.org/cw-fixture-lib': npmDoc(v('1.0.0', '1.0.2'), { time: { '1.0.0': OLD, '1.0.1': OLD, '1.0.2': OLD } }) });

  test('flags a locked npm version that was unpublished, and reports it on the lockfile only', async () => {
    env();
    const r = await scan(tree(lock('1.0.1')), reg());
    assert.deepEqual(findingsOf(r), ['dep-version-unpublished package-lock.json npm cw-fixture-lib@1.0.1']);
    assert.match(r.report.findings[0].detail, /published and later removed/);
  });

  test('a locked version never published at all says so', async () => {
    env();
    const r = await scan(tree(lock('1.0.9')), reg());
    assert.match(r.report.findings[0].detail, /no such version was ever published/);
  });

  test('quiet at a published version; mutation: relocking the unpublished one to it clears the finding', async () => {
    env();
    assert.equal((await scan(tree(lock('1.0.1')), reg())).report.findings.length, 1);
    const fixed = await scan(tree(lock('1.0.2')), reg());
    assert.deepEqual(fixed.report.findings, []);
    assert.equal(fixed.report.summary.filesScanned, 1);
  });

  test('PyPI: a pinned release that is not there, and one spelled differently under PEP 440', async () => {
    env();
    const { fetchImpl } = registry({
      'pypi.org/pypi/cw-fixture-py/json': { info: {}, releases: { '1.0': [{ upload_time_iso_8601: OLD }], '2.0': [] } },
      'pypi.org/pypi/cw-fixture-py/2.1.0/json': { info: {}, urls: [{ upload_time_iso_8601: OLD }] },
    });
    const r = await scan(tree({ 'requirements.txt': 'cw-fixture-py==1.0.0\ncw-fixture-py==1.5\ncw-fixture-py==2.0\ncw-fixture-py==2.1.0\n' }), { fetchImpl });
    assert.deepEqual(findingsOf(r), [
      'dep-version-unpublished requirements.txt pypi cw-fixture-py@1.5',
      'dep-version-unpublished requirements.txt pypi cw-fixture-py@2.0',
    ]);
    assert.match(r.report.findings[1].detail, /every file of the release was deleted/);
  });

  test('crates.io: a locked version 404 on a crate that exists', async () => {
    env();
    const cargoLock = (ver) => `version = 3\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n\n[[package]]\nname = "cw_fixture_crate"\nversion = "${ver}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
    const routes = {
      'crates.io/api/v1/crates/cw_fixture_crate': { crate: { name: 'cw_fixture_crate' } },
      'crates.io/api/v1/crates/cw_fixture_crate/1.0.0': { version: { num: '1.0.0', created_at: OLD } },
    };
    const flagged = await scan(tree({ 'Cargo.lock': cargoLock('1.0.7') }), registry(routes));
    assert.deepEqual(findingsOf(flagged), ['dep-version-unpublished Cargo.lock crates cw_fixture_crate@1.0.7']);
    const fixed = await scan(tree({ 'Cargo.lock': cargoLock('1.0.0') }), registry(routes));
    assert.deepEqual(fixed.report.findings, []);
  });
});

describe('dep-version-very-new', () => {
  const lock = { 'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/cw-fixture-fresh': { version: '3.0.0', resolved: 'https://registry.npmjs.org/cw-fixture-fresh/-/cw-fixture-fresh-3.0.0.tgz' } } } };
  const reg = (published) => registry({
    'registry.npmjs.org/cw-fixture-fresh': (init) => new Response(JSON.stringify(/vnd\.npm\.install-v1/.test(init.headers.accept)
      ? npmDoc(v('2.0.0', '3.0.0'), { modified: published })
      : npmDoc(v('2.0.0', '3.0.0'), { modified: published, time: { '2.0.0': OLD, '3.0.0': published } })), { status: 200 }),
  });

  test('flags a locked version published inside the default 72-hour window', async () => {
    env();
    const r = await scan(tree(lock), reg(hoursAgo(5)));
    assert.deepEqual(findingsOf(r), ['dep-version-very-new package-lock.json npm cw-fixture-fresh@3.0.0']);
    assert.equal(r.report.findings[0].sev, 'low');
    assert.match(r.report.findings[0].detail, /5 hour\(s\) before this run: inside the 72-hour window/);
    assert.equal(r.report.summary.minAgeHours, 72);
  });

  test('quiet outside the window, and the large document is not fetched when the package was modified before it', async () => {
    env();
    const { fetchImpl, calls } = reg(hoursAgo(200));
    const r = await scan(tree(lock), { fetchImpl });
    assert.deepEqual(r.report.findings, []);
    assert.equal(r.report.summary.filesScanned, 1);
    assert.equal(calls.length, 1, 'only the abbreviated document');
    assert.match(calls[0].accept, /vnd\.npm\.install-v1/);
  });

  test('mutation: the window is read from CW_DEPS_EXIST_MIN_AGE_HOURS at call time', async () => {
    env();
    assert.equal((await scan(tree(lock), reg(hoursAgo(5)))).report.findings.length, 1);
    process.env.CW_DEPS_EXIST_MIN_AGE_HOURS = '4';
    const narrowed = await scan(tree(lock), reg(hoursAgo(5)));
    assert.deepEqual(narrowed.report.findings, []);
    assert.equal(narrowed.report.summary.minAgeHours, 4);
    process.env.CW_DEPS_EXIST_MIN_AGE_HOURS = '200';
    assert.equal((await scan(tree(lock), reg(hoursAgo(150)))).report.findings.length, 1);
  });

  test('PyPI and crates.io: the earliest upload and created_at set the age', async () => {
    env();
    const { fetchImpl } = registry({
      'pypi.org/pypi/cw-fixture-new/0.9.0/json': { info: {}, urls: [{ upload_time_iso_8601: hoursAgo(10) }, { upload_time_iso_8601: hoursAgo(2) }] },
      'pypi.org/pypi/cw-fixture-settled/1.0.0/json': { info: {}, urls: [{ upload_time_iso_8601: OLD }] },
      'crates.io/api/v1/crates/cw_fixture_hot/0.2.0': { version: { num: '0.2.0', created_at: hoursAgo(1) } },
    });
    const r = await scan(tree({
      'poetry.lock': '[[package]]\nname = "cw-fixture-new"\nversion = "0.9.0"\n\n[[package]]\nname = "cw-fixture-settled"\nversion = "1.0.0"\n',
      'Cargo.lock': '[[package]]\nname = "cw_fixture_hot"\nversion = "0.2.0"\nsource = "sparse+https://index.crates.io/"\n',
    }), { fetchImpl });
    assert.deepEqual(findingsOf(r), [
      'dep-version-very-new Cargo.lock crates cw_fixture_hot@0.2.0',
      'dep-version-very-new poetry.lock pypi cw-fixture-new@0.9.0',
    ]);
    assert.match(r.report.findings[1].detail, /10 hour/);
  });

  test('a version with no publish time is unmeasured for age, never clean', async () => {
    env();
    const { fetchImpl } = registry({ 'pypi.org/pypi/cw-fixture-undated/1.0.0/json': { info: {}, urls: [{}] } });
    const r = await scan(tree({ 'requirements.txt': 'cw-fixture-undated==1.0.0\n' }), { fetchImpl });
    assert.deepEqual(r.report.findings, []);
    assert.equal(r.report.summary.unmeasured[0].kind, 'age-unknown');
    assert.equal(r.report.summary.partial, true);
  });
});

describe('what could not be measured is said so', () => {
  const root = () => tree({
    'package.json': { dependencies: { 'cw-fixture-a': '^1.0.0', 'cw-fixture-b': '^1.0.0' } },
    'requirements.txt': 'cw-fixture-c==1.0.0\n',
  });

  test('offline: no request is made, every package is unmeasured, and the lane is a void, not clean', async () => {
    env({ CW_DEPS_EXIST_OFFLINE: '1' });
    const { fetchImpl, calls } = registry({});
    const r = await scan(root(), { fetchImpl });
    assert.equal(calls.length, 0);
    assert.deepEqual(r.report.findings, []);
    assert.equal(r.exit, 0);
    assert.equal(r.report.summary.filesScanned, 0);
    assert.equal(r.report.summary.unmeasured.length, 3);
    assert.ok(r.report.summary.unmeasured.every((u) => u.kind === 'offline'));
    assert.match(r.report.summary.voidReason, /no package could be looked up: 3 package\(s\) unmeasured: offline/);
    const dir = mkdtempSync(join(tmpdir(), 'cw-deps-exist-report-'));
    writeFileSync(join(dir, 'deps-exist.json'), JSON.stringify(r.report));
    const read = parseRuleCounts(join(dir, 'deps-exist.json'));
    assert.equal(read.sev, 'noscan', 'the rule-counts reader scores it a void');
    assert.equal(read.ok, false);
  });

  test('a refused connection is unmeasured with its reason, never a finding', async () => {
    env();
    const fetchImpl = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
    const r = await scan(root(), { fetchImpl });
    assert.deepEqual(r.report.findings, []);
    assert.equal(r.report.summary.filesScanned, 0);
    assert.ok(r.report.summary.unmeasured.some((u) => /ECONNREFUSED/.test(u.why)));
  });

  test('429: the package is unmeasured, the registry is not asked again this run, and the read is partial', async () => {
    env({ CW_DEPS_EXIST_CONCURRENCY: '1' });
    const { fetchImpl, calls } = registry({
      'registry.npmjs.org/cw-fixture-a': 429,
      'registry.npmjs.org/cw-fixture-b': npmDoc(v('1.0.0')),
      'pypi.org/pypi/cw-fixture-c/1.0.0/json': { info: {}, urls: [{ upload_time_iso_8601: OLD }] },
    });
    const r = await scan(root(), { fetchImpl });
    assert.deepEqual(r.report.findings, []);
    const npmCalls = calls.filter((c) => c.key.startsWith('registry.npmjs.org'));
    assert.equal(npmCalls.length, 1, 'after the 429 the npm registry is not asked for cw-fixture-b');
    const byPkg = Object.fromEntries(r.report.summary.unmeasured.map((u) => [u.package, u]));
    assert.equal(byPkg['cw-fixture-a'].kind, 'rate-limited');
    assert.match(byPkg['cw-fixture-a'].why, /HTTP 429/);
    assert.equal(byPkg['cw-fixture-b'].kind, 'not-asked');
    assert.match(byPkg['cw-fixture-b'].why, /rate-limited/);
    assert.equal(r.report.summary.filesScanned, 1, 'PyPI still answered for requirements.txt');
    assert.equal(r.report.summary.partial, true);
    assert.ok(r.report.summary.partialReasons.some((x) => /unmeasured/.test(x)));
    assert.equal(r.report.summary.requests.notAsked, 1);
    // Zero findings beside a partial read is a void to the reader, never a clean zero.
    const dir = mkdtempSync(join(tmpdir(), 'cw-deps-exist-report-'));
    writeFileSync(join(dir, 'r.json'), JSON.stringify(r.report));
    assert.equal(parseRuleCounts(join(dir, 'r.json')).sev, 'noscan');
  });

  test('a timeout is unmeasured with the time it waited', async () => {
    env({ CW_DEPS_EXIST_TIMEOUT_MS: '30' });
    // AbortSignal.timeout's timer does not hold the event loop open; a real socket would, so the
    // stub holds it with a timer of its own that the abort clears.
    const fetchImpl = (url, init) => new Promise((_, reject) => {
      const hold = setTimeout(() => reject(new Error('the timeout never fired')), 5000);
      init.signal.addEventListener('abort', () => { clearTimeout(hold); reject(init.signal.reason); });
    });
    const r = await scan(tree({ 'Cargo.toml': '[dependencies]\ncw_fixture_slow = "1"\n' }), { fetchImpl });
    assert.deepEqual(r.report.findings, []);
    assert.equal(r.report.summary.unmeasured[0].kind, 'timeout');
    assert.match(r.report.summary.unmeasured[0].why, /timed out after 30 ms/);
    assert.equal(r.report.summary.filesScanned, 0);
  });

  test('three failures in a row trip the breaker for that registry only', async () => {
    env({ CW_DEPS_EXIST_CONCURRENCY: '1' });
    const deps = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((x) => [`cw-fixture-${x}`, '1']));
    const { fetchImpl, calls } = registry(Object.fromEntries(Object.keys(deps).map((n) => [`registry.npmjs.org/${n}`, 503])));
    const r = await scan(tree({ 'package.json': { dependencies: deps } }), { fetchImpl });
    assert.equal(calls.length, 3);
    assert.equal(r.report.summary.unmeasured.filter((u) => u.kind === 'not-asked').length, 2);
  });

  test('a PyPI version whose every request failed has not shown the name exists either', async () => {
    env();
    const { fetchImpl } = registry({ 'pypi.org/pypi/cw-fixture-c/1.0.0/json': 500 });
    const r = await scan(tree({ 'requirements.txt': 'cw-fixture-c==1.0.0\ncw-fixture-c>=1\n' }), { fetchImpl });
    assert.equal(r.report.summary.filesScanned, 0);
    assert.equal(r.report.summary.unmeasured.length, 2);
  });

  test('a name outside the registry grammar is not sent, and is unmeasured', async () => {
    env();
    const { fetchImpl, calls } = registry({});
    const r = await scan(tree({ 'Cargo.lock': '[[package]]\nname = "../../etc"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n' }), { fetchImpl });
    assert.equal(calls.length, 0);
    assert.equal(r.report.summary.unmeasured[0].kind, 'unaskable');
    assert.ok(unaskable('npm', '@scope/ok-name') === null);
    assert.ok(unaskable('npm', '../x'));
    assert.ok(unaskable('pypi', 'ok', '1.0/../../x'));
  });

  test('no manifest is a void naming why', async () => {
    env();
    const r = await scan(tree({ 'README.md': '# nothing' }), registry({}));
    assert.equal(r.report.summary.noManifest, true);
    assert.equal(r.report.summary.filesScanned, 0);
    assert.match(r.report.summary.voidReason, /no npm, PyPI or Cargo manifest/);
  });

  test('an unparseable manifest is listed and makes the read partial', async () => {
    env();
    const r = await scan(tree({ 'package.json': '{not json', 'requirements.txt': 'cw-fixture-c==1.0.0\n' }), registry({ 'pypi.org/pypi/cw-fixture-c/1.0.0/json': { info: {}, urls: [{ upload_time_iso_8601: OLD }] } }));
    assert.equal(r.report.summary.unparseable[0].path, 'package.json');
    assert.equal(r.report.summary.partial, true);
    assert.equal(r.report.summary.filesScanned, 1);
  });
});

describe('packages from somewhere else are not registry questions', () => {
  test('private registries, git, paths, other indexes and workspace members land in notApplicable, unasked', async () => {
    env();
    const { fetchImpl, calls } = registry({});
    const root = tree({
      '.npmrc': '@cw-private:registry=https://npm.example.internal/\n',
      'package.json': { name: 'app', workspaces: ['packages/*'], dependencies: {
        '@cw-private/thing': '^1.0.0', 'cw-fixture-git': 'github:someone/repo', 'cw-fixture-file': 'file:../x', 'cw-fixture-member': '*',
      } },
      'package-lock.json': { lockfileVersion: 3, packages: {
        '': { name: 'app' }, 'packages/member': { name: 'cw-fixture-member', version: '1.0.0' },
        'node_modules/cw-fixture-member': { link: true, resolved: 'packages/member' },
        'node_modules/cw-fixture-mirror': { version: '1.0.0', resolved: 'https://artifacts.example.internal/npm/cw-fixture-mirror-1.0.0.tgz' },
        'node_modules/cw-fixture-bundled': { version: '1.0.0', inBundle: true },
      } },
      'py/requirements.txt': '--index-url https://pypi.example.internal/simple\ncw-fixture-internal==1.0\n',
      'py2/pyproject.toml': '[project]\nname = "cw-fixture-py-app"\ndependencies = ["cw-fixture-urlpkg @ https://example.invalid/x.whl"]\n',
      'rs/Cargo.toml': '[package]\nname = "cw_fixture_rs_app"\nversion = "0.1.0"\n\n[dependencies]\ncw_fixture_local = { path = "../local" }\ncw_fixture_gitdep = { git = "https://example.invalid/r" }\n',
      'rs/Cargo.lock': '[[package]]\nname = "cw_fixture_rs_app"\nversion = "0.1.0"\n\n[[package]]\nname = "cw_fixture_gitdep"\nversion = "0.1.0"\nsource = "git+https://example.invalid/r#abc"\n',
    });
    const r = await scan(root, { fetchImpl });
    assert.equal(calls.length, 0, `asked: ${calls.map((c) => c.key).join(', ')}`);
    assert.deepEqual(r.report.findings, []);
    const why = Object.fromEntries(r.report.summary.notApplicable.map((n) => [`${n.path} ${n.package}`, n.why]));
    assert.match(why['package.json @cw-private/thing'], /\.npmrc sends @cw-private to npm\.example\.internal/);
    assert.match(why['package.json cw-fixture-git'], /repository shorthand|github/);
    assert.match(why['package.json cw-fixture-file'], /file:/);
    assert.match(why['package-lock.json cw-fixture-mirror'], /artifacts\.example\.internal/);
    assert.match(why['package-lock.json cw-fixture-bundled'], /bundled/);
    assert.match(why['py/requirements.txt cw-fixture-internal'], /pypi\.example\.internal/);
    assert.match(why['py2/pyproject.toml cw-fixture-urlpkg'], /URL/);
    assert.match(why['rs/Cargo.lock cw_fixture_gitdep'], /git source/);
    assert.match(why['rs/Cargo.toml cw_fixture_local'], /path/);
    assert.equal(r.report.summary.filesScanned, 0);
    assert.match(r.report.summary.voidReason, /every package resolves from somewhere this lane does not query/);
    assert.equal(r.report.summary.partial, undefined, 'another registry is out of scope, not a failed read');
  });

  test('an .npmrc that exists and cannot be read fails the npm manifests closed, never public', async () => {
    env();
    const root = tree({ 'package.json': { dependencies: { 'cw-fixture-a': '1' } } });
    mkdirSync(join(root, '.npmrc'));
    const { fetchImpl, calls } = registry({});
    const r = await scan(root, { fetchImpl });
    assert.equal(calls.length, 0);
    assert.match(r.report.summary.unparseable[0].why, /\.npmrc unreadable \(EISDIR\)/);
    assert.equal(r.report.summary.filesScanned, 0);
  });

  test('a name absent from PyPI in a file that also installs from another index is not called absent', async () => {
    env();
    const r = await scan(tree({ 'requirements.txt': '--extra-index-url https://pypi.example.internal/simple\ncw-fixture-maybe>=1\n' }), registry({}));
    assert.deepEqual(r.report.findings, []);
    assert.match(r.report.summary.notApplicable[0].why, /also installs from pypi\.example\.internal/);
  });
});

describe('parsers', () => {
  test('.npmrc routing ignores the public registry', () => {
    const r = npmrcRouting('registry=https://registry.npmjs.org/\n@a:registry=https://r.example/\n# x\n');
    assert.equal(r.registry, null);
    assert.equal(r.scopes.get('@a'), 'r.example');
  });
  test('PEP 508 and requirements', () => {
    assert.deepEqual(pep508('Foo[bar]==1.2.3 ; python_version<"3"'), { name: 'Foo', version: '1.2.3' });
    assert.deepEqual(pep508('foo>=1,<2'), { name: 'foo', version: null });
    assert.deepEqual(pep508('foo==1.*'), { name: 'foo', version: null });
    const r = parseRequirements('-r base.txt\n-e .\nfoo==1.0 \\\n    --hash=sha256:abc\nbar  # comment\n./local.whl\n');
    assert.deepEqual(r.entries, [{ name: 'foo', version: '1.0' }, { name: 'bar', version: null }]);
  });
  test('PEP 440 spellings of one release compare equal', () => {
    assert.equal(canonPep440('1.0.0'), canonPep440('1.0'));
    assert.equal(canonPep440('1.0.0-alpha.1'), canonPep440('1.0a1'));
    assert.equal(canonPep440('1.0-1'), canonPep440('1.0.post1'));
    assert.notEqual(canonPep440('1.0.1'), canonPep440('1.0'));
  });
  test('Cargo: renamed packages, exact pins, workspace inheritance and target tables', () => {
    const t = parseCargoToml('[dependencies]\nalias = { package = "real_crate", version = "=1.2.3" }\ninherited = { workspace = true }\n\n[target.\'cfg(unix)\'.dependencies]\nunixy = "0.2"\n\n[workspace.dependencies]\nshared = "1"\n');
    assert.equal(t.entries.length, 3);
    assert.ok(t.entries.some((e) => e.name === 'real_crate' && e.version === '1.2.3'));
    assert.ok(t.entries.some((e) => e.name === 'unixy'));
    assert.ok(!t.entries.some((e) => e.name === 'inherited'));
    const l = parseCargoLock('[[package]]\nname = "me"\nversion = "0.1.0"\n');
    assert.deepEqual(l.localNames, ['me']);
    assert.deepEqual(l.entries, []);
  });
  test('pyproject: project, optional, groups and poetry tables', () => {
    const p = parsePyproject('[project]\nname = "app"\ndependencies = ["a==1.0", "b"]\n[project.optional-dependencies]\nx = ["c>=1"]\n[dependency-groups]\ndev = ["d", {include-group = "x"}]\n[tool.poetry.dependencies]\npython = "^3.11"\ne = "==2.0"\nf = { path = "../f" }\n');
    const names = p.entries.map((e) => `${e.name}${e.version ? `@${e.version}` : ''}${e.skip ? '!' : ''}`).sort();
    assert.deepEqual(names, ['a@1.0', 'b', 'c', 'd', 'e@2.0', 'f!']);
  });
});

describe('output and CLI', () => {
  test('deterministic: the same tree and registry give byte-identical reports', async () => {
    env();
    const files = { 'package.json': { dependencies: { 'cw-fixture-z': '1', 'cw-fixture-a': '1' } }, 'requirements.txt': 'cw-fixture-q\n' };
    const one = await scan(tree(files), registry({}));
    const two = await scan(tree(files), registry({}));
    assert.equal(JSON.stringify(one.report), JSON.stringify(two.report));
    assert.deepEqual(findingsOf(one), [
      'dep-not-in-registry package.json npm cw-fixture-a',
      'dep-not-in-registry package.json npm cw-fixture-z',
      'dep-not-in-registry requirements.txt pypi cw-fixture-q',
    ]);
  });

  test('the CLI reads a file:// registry mirror, prints the report and exits 0', () => {
    const mirror = tree({
      'cw-fixture-real': npmDoc(v('1.0.0'), { time: { '1.0.0': OLD } }),
      '@cw-scope/real': npmDoc(v('2.0.0'), { time: { '2.0.0': hoursAgo(3) } }),
    });
    const root = tree({ 'package-lock.json': { lockfileVersion: 3, packages: {
      'node_modules/cw-fixture-real': { version: '1.0.0', resolved: 'https://registry.npmjs.org/x.tgz' },
      'node_modules/@cw-scope/real': { version: '2.0.0', resolved: 'https://registry.npmjs.org/y.tgz' },
      'node_modules/cw-fixture-gone': { version: '0.1.0', resolved: 'https://registry.npmjs.org/z.tgz' },
    } } });
    const r = spawnSync(process.execPath, [SCANNER, root], { encoding: 'utf8', env: { ...process.env, CW_NOW: NOW, CW_DEPS_EXIST_NPM_URL: pathToFileURL(mirror).href, CW_DEPS_EXIST_OFFLINE: '' } });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.tool, 'deps-exist');
    assert.deepEqual(j.findings.map((f) => `${f.rule} ${f.package}`), ['dep-version-very-new @cw-scope/real', 'dep-not-in-registry cw-fixture-gone']);
    assert.equal(j.summary.sources.npm, 'file (CW_DEPS_EXIST_NPM_URL)', 'the label never carries a local path');
    assert.equal(j.summary.requests.file, 3);
  });

  test('the CLI exits 2 on a path that is not a directory', () => {
    const root = tree({ 'f.txt': 'x' });
    const r = spawnSync(process.execPath, [SCANNER, join(root, 'f.txt')], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not a directory/);
  });
});

describe('the monitor extractor', () => {
  const write = (report) => { const d = mkdtempSync(join(tmpdir(), 'cw-deps-exist-x-')); writeFileSync(join(d, 'deps-exist.json'), JSON.stringify(report)); return d; };

  test('a void keeps its reason and its unmeasured count, and is never a clean zero', async () => {
    env({ CW_DEPS_EXIST_OFFLINE: '1' });
    const r = await scan(tree({ 'package.json': { dependencies: { 'cw-fixture-a': '1' } } }), registry({}));
    const c = _depsExistCounts(write(r.report), 'deps-exist.json');
    assert.equal(c.nosrc, true);
    assert.equal(c.unmeasured, 1);
    assert.match(c.voidReason, /offline/);
    assert.equal(c.total, 0);
  });

  test('rows carry place, not line; a partial read says its counts are a floor', async () => {
    env({ CW_DEPS_EXIST_CONCURRENCY: '1' });
    const r = await scan(tree({ 'package.json': { dependencies: { 'cw-fixture-a': '1', 'cw-fixture-b': '1' } } }), registry({ 'registry.npmjs.org/cw-fixture-b': 429 }));
    const c = _depsExistCounts(write(r.report), 'deps-exist.json');
    assert.equal(c.high, 1);
    assert.equal(c.unmeasured, 1);
    assert.match(c.partial.note, /1 package\(s\) were not looked up/);
  });
});
