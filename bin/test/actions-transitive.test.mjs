// bin/test/actions-transitive.test.mjs — the actions a repository's actions use: nested tag pins,
// nested docker images by tag, end-of-life Node runtimes and the depth cap, each with a fixture that
// flags, one that stays quiet and the mutation between them; the unmeasured paths (no gh, rate
// limit, 404, offline with an empty cache) never read as clean; and cached re-runs byte-identical.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanActionsTransitive, parseUses, usesOf, isFullSha, isDigestPinned, classifyGhFailure, maxDepth, cacheDir, findActionFiles } from '../actions-transitive.mjs';
import { parseYaml } from '../actions-gaps.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'actions-transitive.mjs');
const T = mkdtempSync(join(tmpdir(), 'cw-actions-transitive-'));
test.after(() => rmSync(T, { recursive: true, force: true }));

const sha = (c) => c.repeat(40).slice(0, 40);
const A = sha('a'); const B = sha('b'); const C = sha('c'); const D = sha('d'); const E = sha('e');
const DIGEST = `sha256:${'f'.repeat(64)}`;

let n = 0;
/** A repository tree: files is { relPath: text }. */
function repo(files) {
  const root = join(T, `repo-${++n}`);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const workflow = (...uses) => `name: ci\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${uses.map((u) => `      - uses: ${u}\n`).join('')}`;
const composite = (...uses) => `name: c\nruns:\n  using: composite\n  steps:\n${uses.map((u) => `    - uses: ${u}\n`).join('')}    - run: echo done\n      shell: bash\n`;
const nodeAction = (v) => `name: n\nruns:\n  using: ${v}\n  main: index.js\n`;
const dockerAction = (image) => `name: d\nruns:\n  using: docker\n  image: '${image}'\n`;

/**
 * A stand-in for the GitHub API. refs: { 'o/r@ref': sha }; files: { 'o/r[/path]@sha': text }.
 * fail: { kind, reason } answers every call with that failure. Calls are recorded.
 */
function fakeApi({ refs = {}, files = {}, fail = null } = {}) {
  const calls = [];
  const fn = (p) => {
    calls.push(p);
    if (fail) return { ok: false, ...fail };
    let m = /^repos\/([^/]+)\/([^/]+)\/commits\/(.+)$/.exec(p);
    if (m) {
      const s = refs[`${m[1]}/${m[2]}@${decodeURIComponent(m[3])}`];
      return s ? { ok: true, json: { sha: s } } : { ok: false, kind: 'not-found', reason: 'gh: Not Found (HTTP 404)' };
    }
    m = /^repos\/([^/]+)\/([^/]+)\/contents\/(?:(.+)\/)?(action\.ya?ml)\?ref=([0-9a-f]{40})$/.exec(p);
    if (m) {
      const key = `${m[1]}/${m[2]}${m[3] ? `/${decodeURIComponent(m[3])}` : ''}@${m[5]}`;
      const text = m[4] === 'action.yml' ? files[key] : files[`${key}#yaml`];
      return text != null ? { ok: true, json: { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') } }
        : { ok: false, kind: 'not-found', reason: 'gh: Not Found (HTTP 404)' };
    }
    return { ok: false, kind: 'error', reason: `unexpected path ${p}` };
  };
  fn.calls = calls;
  return fn;
}
const NOCACHE = { CW_ACTIONS_TRANSITIVE_CACHE: 'off' };
const scan = (root, gh, env = {}) => scanActionsTransitive(root, { env: { ...NOCACHE, ...env }, gh });

// ── units ────────────────────────────────────────────────────────────────────────────────────────
test('parseUses names remote actions with and without a subpath, docker images, local paths and the rest', () => {
  assert.deepEqual(parseUses(`actions/checkout@${A}`), { kind: 'remote', value: `actions/checkout@${A}`, owner: 'actions', repo: 'checkout', path: '', ref: A });
  assert.equal(parseUses('github/codeql-action/init@v3').path, 'init');
  assert.equal(parseUses('github/codeql-action/init@v3').ref, 'v3');
  assert.equal(parseUses('docker://alpine:3.19').kind, 'docker');
  assert.equal(parseUses('docker://alpine:3.19').image, 'alpine:3.19');
  assert.equal(parseUses('./.github/actions/x').kind, 'local');
  assert.equal(parseUses('o/r/.github/workflows/ci.yml@v1').kind, 'reusable-workflow');
  assert.equal(parseUses('${{ matrix.action }}').kind, 'dynamic');
  assert.equal(parseUses('no-ref-here').kind, 'unknown');
});

test('pins: a full SHA and a sha256 digest are pins; a tag, a short SHA and a bare image are not', () => {
  assert.equal(isFullSha(A), true);
  assert.equal(isFullSha('abc1234'), false);
  assert.equal(isFullSha('v4'), false);
  assert.equal(isDigestPinned(`alpine@${DIGEST}`), true);
  assert.equal(isDigestPinned('alpine:3.19'), false);
});

test('usesOf reads job steps, job-level calls and composite steps', () => {
  const wf = parseYaml('on: push\njobs:\n  a:\n    uses: o/r/.github/workflows/x.yml@v1\n  b:\n    runs-on: x\n    steps:\n      - uses: o/s@v1\n      - run: echo\n');
  assert.deepEqual(usesOf(wf), ['o/r/.github/workflows/x.yml@v1', 'o/s@v1']);
  assert.deepEqual(usesOf(parseYaml(composite('o/t@v2'))), ['o/t@v2']);
});

test('gh failures classify into a closed set', () => {
  assert.equal(classifyGhFailure('gh: Not Found (HTTP 404)'), 'not-found');
  assert.equal(classifyGhFailure('gh: API rate limit exceeded for user (HTTP 403)'), 'rate-limited');
  assert.equal(classifyGhFailure('gh: Resource not accessible by integration (HTTP 403)'), 'forbidden');
  assert.equal(classifyGhFailure('To get started with GitHub CLI, please run:  gh auth login'), 'no-token');
  assert.equal(classifyGhFailure('error connecting to api.github.com: dial tcp: lookup api.github.com: no such host'), 'network');
  assert.equal(classifyGhFailure('something else'), 'error');
});

test('depth and cache dir are read at call time, with defaults and an off switch', () => {
  assert.equal(maxDepth({}), 3);
  assert.equal(maxDepth({ CW_ACTIONS_TRANSITIVE_DEPTH: '5' }), 5);
  assert.equal(maxDepth({ CW_ACTIONS_TRANSITIVE_DEPTH: '0' }), 3);
  assert.equal(cacheDir({ CW_ACTIONS_TRANSITIVE_CACHE: 'off' }), null);
  assert.equal(cacheDir({ CW_ACTIONS_TRANSITIVE_CACHE: join(T, 'c') }), join(T, 'c'));
  assert.match(cacheDir({}), /\.commitwork[/\\]cache[/\\]actions-transitive$/);
});

// ── transitive-unpinned-uses ─────────────────────────────────────────────────────────────────────
test('flags: a SHA-pinned composite action whose nested uses is a tag', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const gh = fakeApi({ refs: { 'other/tool@v2': B }, files: { [`acme/setup@${A}`]: composite('other/tool@v2'), [`other/tool@${B}`]: nodeAction('node20') } });
  const out = scan(root, gh);
  assert.equal(out.summary.void, false);
  assert.equal(out.summary.filesScanned, 2);
  assert.equal(out.findings.length, 1);
  const [f] = out.findings;
  assert.equal(f.rule, 'transitive-unpinned-uses');
  assert.equal(f.sev, 'high');
  assert.equal(f.cwe, 'CWE-829');
  assert.equal(f.path, '.github/workflows/ci.yml');
  assert.deepEqual(f.chain, [`acme/setup@${A}`, 'other/tool@v2']);
  assert.equal(f.topLevelSha, true);
  assert.match(f.detail, /even though the top-level reference is SHA-pinned/);
  assert.equal(f.line, undefined, 'identity never carries a line');
  assert.equal(out.summary.topLevelShaPinned, 1);
  assert.deepEqual(out.summary.actions.map((a) => a.kind), ['composite', 'javascript']);
});

test('quiet: an all-SHA chain', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const gh = fakeApi({ files: { [`acme/setup@${A}`]: composite(`other/tool@${B}`), [`other/tool@${B}`]: nodeAction('node20') } });
  const out = scan(root, gh);
  assert.equal(out.findings.length, 0);
  assert.equal(out.summary.filesScanned, 2);
  assert.equal(out.summary.partial, undefined);
  assert.equal(out.summary.void, false);
});

test('mutation: pinning the nested uses to its SHA turns the flagging fixture quiet', () => {
  const files = { [`acme/setup@${A}`]: composite('other/tool@v2'), [`other/tool@${B}`]: nodeAction('node20') };
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  assert.equal(scan(root, fakeApi({ refs: { 'other/tool@v2': B }, files })).findings.length, 1);
  files[`acme/setup@${A}`] = files[`acme/setup@${A}`].replace('other/tool@v2', `other/tool@${B}`);
  assert.deepEqual(scan(root, fakeApi({ files })).findings, []);
});

test('a tag-pinned top level is walked through its resolved SHA and records that it was not a SHA', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow('acme/setup@v1') });
  const gh = fakeApi({ refs: { 'acme/setup@v1': A, 'other/tool@main': B }, files: { [`acme/setup@${A}`]: composite('other/tool@main'), [`other/tool@${B}`]: nodeAction('node20') } });
  const out = scan(root, gh);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].topLevelSha, false);
  assert.equal(out.summary.topLevelShaPinned, 0);
  assert.equal(out.summary.actions[0].sha, A);
});

test('an in-repo composite action is a starting point; a nested checkout of the tree is not walked', () => {
  const root = repo({
    '.github/workflows/ci.yml': workflow('./.github/actions/local'),
    '.github/actions/local/action.yml': composite(`acme/setup@${A}`),
    '.claude/worktrees/copy/action.yml': composite(`acme/setup@${A}`),
  });
  assert.deepEqual(findActionFiles(root), ['.github/actions/local/action.yml']);
  const gh = fakeApi({ refs: { 'other/tool@v2': B }, files: { [`acme/setup@${A}`]: composite('other/tool@v2'), [`other/tool@${B}`]: nodeAction('node20') } });
  const out = scan(root, gh);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].path, '.github/actions/local/action.yml');
  assert.equal(out.summary.actionFiles, 1);
});

test('a subpath action is fetched from its directory, and action.yaml is tried after action.yml', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/kit/sub/dir@${A}`) });
  const gh = fakeApi({ files: { [`acme/kit/sub/dir@${A}#yaml`]: nodeAction('node16') } });
  const out = scan(root, gh);
  assert.ok(gh.calls.includes(`repos/acme/kit/contents/sub/dir/action.yml?ref=${A}`));
  assert.ok(gh.calls.includes(`repos/acme/kit/contents/sub/dir/action.yaml?ref=${A}`));
  assert.equal(out.summary.actions[0].file, 'action.yaml');
  assert.equal(out.findings[0].rule, 'transitive-node-eol');
});

// ── transitive-node-eol ──────────────────────────────────────────────────────────────────────────
test('node-eol flags node16 and node12 anywhere in the walk; mutation to node20 is quiet', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const files = { [`acme/setup@${A}`]: composite(`other/tool@${B}`), [`other/tool@${B}`]: nodeAction('node16') };
  const out = scan(root, fakeApi({ files }));
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].rule, 'transitive-node-eol');
  assert.equal(out.findings[0].sev, 'low');
  assert.equal(out.findings[0].cwe, 'CWE-1104');
  assert.deepEqual(out.findings[0].chain, [`acme/setup@${A}`, `other/tool@${B}`]);
  files[`other/tool@${B}`] = nodeAction('node12');
  assert.equal(scan(root, fakeApi({ files })).findings[0].rule, 'transitive-node-eol');
  files[`other/tool@${B}`] = nodeAction('node20');
  assert.deepEqual(scan(root, fakeApi({ files })).findings, []);
});

// ── transitive-docker-unpinned ───────────────────────────────────────────────────────────────────
test('docker: an action image by tag flags; by digest is quiet; a Dockerfile image is out of scope and counted', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/img@${A}`) });
  const byTag = scan(root, fakeApi({ files: { [`acme/img@${A}`]: dockerAction('docker://alpine:3.19') } }));
  assert.equal(byTag.findings.length, 1);
  assert.equal(byTag.findings[0].rule, 'transitive-docker-unpinned');
  assert.equal(byTag.findings[0].sev, 'high');
  assert.equal(byTag.findings[0].cwe, 'CWE-829');
  assert.equal(byTag.summary.actions[0].image, 'docker://alpine:3.19');
  const byDigest = scan(root, fakeApi({ files: { [`acme/img@${A}`]: dockerAction(`docker://alpine@${DIGEST}`) } }));
  assert.deepEqual(byDigest.findings, []);
  const dockerfile = scan(root, fakeApi({ files: { [`acme/img@${A}`]: dockerAction('Dockerfile') } }));
  assert.deepEqual(dockerfile.findings, []);
  assert.equal(dockerfile.summary.dockerfileImages, 1);
});

test('docker: a composite step that runs docker://image:tag flags with the step in its chain; by digest is quiet', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const out = scan(root, fakeApi({ files: { [`acme/setup@${A}`]: composite('docker://busybox:latest') } }));
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].rule, 'transitive-docker-unpinned');
  assert.deepEqual(out.findings[0].chain, [`acme/setup@${A}`, 'docker://busybox:latest']);
  const quiet = scan(root, fakeApi({ files: { [`acme/setup@${A}`]: composite(`docker://busybox@${DIGEST}`) } }));
  assert.deepEqual(quiet.findings, []);
});

// ── transitive-depth-exceeded ────────────────────────────────────────────────────────────────────
test('depth cap: the walk stops at CW_ACTIONS_TRANSITIVE_DEPTH and says so; a deeper cap walks it all', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`o/one@${A}`) });
  const files = {
    [`o/one@${A}`]: composite(`o/two@${B}`),
    [`o/two@${B}`]: composite(`o/three@${C}`),
    [`o/three@${C}`]: composite(`o/four@${D}`),
    [`o/four@${D}`]: nodeAction('node20'),
  };
  const capped = fakeApi({ files });
  const out = scan(root, capped, { CW_ACTIONS_TRANSITIVE_DEPTH: '2' });
  assert.equal(out.summary.maxDepth, 2);
  assert.equal(out.summary.filesScanned, 2);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].rule, 'transitive-depth-exceeded');
  assert.equal(out.findings[0].sev, 'low');
  assert.deepEqual(out.findings[0].chain, [`o/one@${A}`, `o/two@${B}`]);
  assert.ok(!capped.calls.some((p) => p.includes('/three/')), 'nothing past the cap is fetched');
  const full = scan(root, fakeApi({ files }), { CW_ACTIONS_TRANSITIVE_DEPTH: '4' });
  assert.deepEqual(full.findings, []);
  assert.equal(full.summary.filesScanned, 4);
});

test('depth cap: a tag pin stated in the last walked file is still judged', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`o/one@${A}`) });
  const files = { [`o/one@${A}`]: composite('o/two@v1') };
  const out = scan(root, fakeApi({ files }), { CW_ACTIONS_TRANSITIVE_DEPTH: '1' });
  assert.deepEqual(out.findings.map((f) => f.rule).sort(), ['transitive-depth-exceeded', 'transitive-unpinned-uses']);
});

// ── unmeasured ───────────────────────────────────────────────────────────────────────────────────
test('no gh: nothing fetched is a void with the reason, never clean, and gh is asked once', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`, `acme/other@${B}`) });
  const gh = fakeApi({ fail: { kind: 'no-gh', reason: 'gh is not on PATH' } });
  const out = scan(root, gh);
  assert.equal(out.summary.void, true);
  assert.equal(out.summary.filesScanned, 0);
  assert.match(out.summary.voidReason, /could be fetched.*gh is not on PATH.*not a clean result/);
  assert.equal(out.summary.unmeasured, 2);
  assert.deepEqual(out.findings, []);
  assert.equal(gh.calls.length, 1, 'a missing gh holds for every later call');
});

test('rate limit, no token and network failures are voids too', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  for (const kind of ['rate-limited', 'no-token', 'network', 'forbidden']) {
    const out = scan(root, fakeApi({ fail: { kind, reason: `${kind} here` } }));
    assert.equal(out.summary.void, true, kind);
    assert.match(out.summary.voidReason, new RegExp(`${kind} here`));
  }
});

test('one branch 404s: the rest is measured and the report is partial, naming the branch', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const gh = fakeApi({ files: { [`acme/setup@${A}`]: composite(`gone/away@${B}`, `other/tool@${C}`), [`other/tool@${C}`]: nodeAction('node20') } });
  const out = scan(root, gh);
  assert.equal(out.summary.void, false);
  assert.equal(out.summary.partial, true);
  assert.equal(out.summary.unmeasured, 1);
  assert.deepEqual(out.summary.unmeasuredBranches[0].chain, [`acme/setup@${A}`, `gone/away@${B}`]);
  assert.match(out.summary.unmeasuredBranches[0].reason, /neither action\.yml nor action\.yaml/);
});

test('offline with an empty cache: unmeasured, and gh is never run', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const gh = fakeApi({ files: { [`acme/setup@${A}`]: nodeAction('node20') } });
  const out = scanActionsTransitive(root, { env: { CW_ACTIONS_TRANSITIVE_OFFLINE: '1', CW_ACTIONS_TRANSITIVE_CACHE: join(T, 'empty-cache') }, gh });
  assert.equal(gh.calls.length, 0);
  assert.equal(out.summary.void, true);
  assert.match(out.summary.voidReason, /offline.*not in the cache/);
});

test('no third-party reference at all is not applicable, with the reason; no workflows is a void', () => {
  const local = scan(repo({ '.github/workflows/ci.yml': workflow('./.github/actions/x') }), fakeApi());
  assert.equal(local.summary.applicable, false);
  assert.match(local.summary.notApplicableReason, /nothing transitive to walk/);
  const none = scan(repo({ 'README.md': 'x' }), fakeApi());
  assert.equal(none.summary.void, true);
  assert.match(none.summary.voidReason, /no \.github\/workflows/);
});

// ── cache ────────────────────────────────────────────────────────────────────────────────────────
test('cache: two runs are byte-identical, the second reads SHA content from the cache, and an offline run answers from it', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`, `acme/img@${E}`) });
  const files = { [`acme/setup@${A}`]: composite(`other/tool@${B}`), [`other/tool@${B}`]: nodeAction('node16'), [`acme/img@${E}`]: dockerAction('docker://alpine:3') };
  const env = { CW_ACTIONS_TRANSITIVE_CACHE: join(T, 'cache-1') };
  const first = scanActionsTransitive(root, { env, gh: fakeApi({ files }) });
  const second = fakeApi({ files });
  const again = scanActionsTransitive(root, { env, gh: second });
  assert.equal(JSON.stringify(again), JSON.stringify(first));
  assert.equal(second.calls.length, 0, 'content at a SHA comes from the cache');
  const offline = scanActionsTransitive(root, { env: { ...env, CW_ACTIONS_TRANSITIVE_OFFLINE: '1' }, gh: () => { throw new Error('offline must not call gh'); } });
  assert.equal(JSON.stringify(offline), JSON.stringify(first));
  assert.equal(first.findings.length, 2);
});

test('cache: a tag resolved offline comes from the cache and is stated as possibly stale', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const files = { [`acme/setup@${A}`]: composite('other/tool@v2'), [`other/tool@${B}`]: nodeAction('node20') };
  const env = { CW_ACTIONS_TRANSITIVE_CACHE: join(T, 'cache-2') };
  const online = scanActionsTransitive(root, { env, gh: fakeApi({ refs: { 'other/tool@v2': B }, files }) });
  assert.equal(online.summary.staleRefs, 0);
  const off1 = scanActionsTransitive(root, { env: { ...env, CW_ACTIONS_TRANSITIVE_OFFLINE: '1' } });
  const off2 = scanActionsTransitive(root, { env: { ...env, CW_ACTIONS_TRANSITIVE_OFFLINE: '1' } });
  assert.equal(JSON.stringify(off1), JSON.stringify(off2));
  assert.deepEqual(off1.findings, online.findings);
  assert.equal(off1.summary.staleRefs, 1);
  assert.equal(off1.summary.partial, true);
});

// ── the CLI, through CW_GH_BIN ───────────────────────────────────────────────────────────────────
function fakeGhBin(data) {
  const dataPath = join(T, `gh-data-${++n}.json`);
  writeFileSync(dataPath, JSON.stringify(data));
  const p = join(T, `gh-${n}.mjs`);
  writeFileSync(p, `import { readFileSync } from 'node:fs';
const d = JSON.parse(readFileSync(${JSON.stringify(dataPath)}, 'utf8'));
const path = process.argv[3];
if (d.fail) { process.stderr.write(d.fail + '\\n'); process.exit(1); }
if (path in d.answers) { process.stdout.write(JSON.stringify(d.answers[path])); process.exit(0); }
process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1);
`);
  return p;
}
const runCli = (root, env) => spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8', env: { ...process.env, ...env } });

test('CLI: gh answers through CW_GH_BIN, exit 0, and two runs print the same bytes', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const b64 = (s) => ({ type: 'file', encoding: 'base64', content: Buffer.from(s).toString('base64') });
  const bin = fakeGhBin({ answers: {
    [`repos/acme/setup/contents/action.yml?ref=${A}`]: b64(composite('other/tool@v2')),
    'repos/other/tool/commits/v2': { sha: B },
    [`repos/other/tool/contents/action.yml?ref=${B}`]: b64(nodeAction('node20')),
  } });
  const env = { CW_GH_BIN: bin, CW_ACTIONS_TRANSITIVE_CACHE: join(T, 'cli-cache') };
  const r1 = runCli(root, env);
  const r2 = runCli(root, env);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout, r2.stdout);
  const out = JSON.parse(r1.stdout);
  assert.equal(out.tool, 'actions-transitive');
  assert.deepEqual(out.findings.map((f) => f.rule), ['transitive-unpinned-uses']);
});

test('CLI: gh failing on every call writes a void report and exits 2; gh absent likewise', () => {
  const root = repo({ '.github/workflows/ci.yml': workflow(`acme/setup@${A}`) });
  const limited = runCli(root, { CW_GH_BIN: fakeGhBin({ fail: 'gh: API rate limit exceeded (HTTP 403)' }), CW_ACTIONS_TRANSITIVE_CACHE: 'off' });
  assert.equal(limited.status, 2);
  const out = JSON.parse(limited.stdout);
  assert.equal(out.summary.void, true);
  assert.match(out.summary.voidReason, /rate limit/);
  const absent = runCli(root, { CW_GH_BIN: join(T, 'no-such-gh'), CW_ACTIONS_TRANSITIVE_CACHE: 'off' });
  assert.equal(absent.status, 2);
  assert.equal(JSON.parse(absent.stdout).summary.void, true);
});

test('CLI: an unreadable root exits 2 with no report', () => {
  const r = runCli(join(T, 'does-not-exist'), { CW_ACTIONS_TRANSITIVE_CACHE: 'off' });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
});
