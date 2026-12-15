// The GitHub Action's pipeline: the source parser (bin/lib/source-nodes.mjs), the stages from site map
// to exclusion markers (bin/lib/action-pipeline.mjs), and what the helper makes of their SARIF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSource, detectLanguage } from '../lib/source-nodes.mjs';
import { runPipeline, runPipelineFiles, loadClassTable, loadRemediationRules, readDismissals } from '../lib/action-pipeline.mjs';
import { readSarifSummary, decide, laneTools } from '../lib/github-action.mjs';
import { FINGERPRINT_KEY } from '../lib/sarif-export.mjs';

const posix = { skip: process.platform === 'win32' && 'git and paths are POSIX here' };
const names = (p) => p.nodes.map((n) => `${n.qname}:${n.startLine}-${n.endLine}`);

// ── the parser ──────────────────────────────────────────────────────────────

test('JavaScript: functions, classes and methods with their lines; a default parameter or object argument is no boundary', () => {
  const src = [
    'export function a(x, opts = {}) {', //1
    '  return b(x, { k: 1 });', //2
    '}', //3
    'class Svc {', //4
    '  run() { return a(1); }', //5
    '}', //6
    'const h = async (req) => {', //7
    '  spawn(cmd, [req.body], { shell: true });', //8
    '};', //9
  ].join('\n');
  const p = parseSource('x.mjs', src);
  assert.equal(p.provenance, 'lexed');
  assert.deepEqual(names(p), ['<file>:1-9', 'a:1-3', 'Svc:4-6', 'Svc.run:5-5', 'h:7-9']);
  assert.deepEqual(p.nodes.find((n) => n.name === 'a').calls, ['b']);
  assert.deepEqual(p.nodes.find((n) => n.name === 'h').calls, ['spawn']);
  assert.deepEqual(p.inputLines, [8]);
});

test('Python, Go and Rust: nodes, routes and the handler a route names', () => {
  const py = parseSource('app.py', ['@app.route("/x")', 'def view():', '    """doc', 'still doc"""', '    return run()', '', 'class K:', '    def m(self):', '        pass'].join('\n'));
  assert.deepEqual(names(py), ['<file>:1-9', 'view:2-5', 'K:7-9', 'K.m:8-9']);
  assert.deepEqual(py.routes.map((r) => r.path), ['/x']);
  const go = parseSource('main.go', ['package main', 'func Get(a int) error {', '  return do(a)', '}', 'func main() { http.HandleFunc("/h", Get) }'].join('\n'));
  assert.deepEqual(names(go), ['<file>:1-5', 'Get:2-4', 'main:5-5']);
  assert.deepEqual(go.routes.map((r) => [r.path, r.handler]), [['/h', 'Get']]);
  const rs = parseSource('lib.rs', ['impl Foo for Bar {', '  fn go(&self) {}', '}', '#[get("/r")]', 'fn idx() -> String { String::new() }'].join('\n'));
  assert.deepEqual(names(rs), ['<file>:1-5', 'Bar:1-3', 'Bar.go:2-2', 'idx:5-5']);
  assert.deepEqual(rs.routes.map((r) => `${r.method} ${r.path}`), ['GET /r']);
});

test('an unknown language is read as a file only, and a file the lexer cannot close is void, never guessed', () => {
  assert.equal(parseSource('notes.xyz', 'hello').provenance, 'file-only');
  assert.equal(detectLanguage('Dockerfile'), 'dockerfile');
  const torn = parseSource('t.js', 'const s = `never closed');
  assert.equal(torn.provenance, 'void');
  assert.deepEqual(names(torn), ['<file>:1-1']);
});

test('exclusion markers: a reason is required, blocks must close, and a marker inside a string is not a marker', () => {
  const src = [
    '// commitwork-exclude-start[CWE-78]: fixture runs a fixed command', //1
    'run(a);', //2
    '// commitwork-exclude-end', //3
    'x(); // commitwork-exclude-line', //4
    '// commitwork-exclude-next-line: generated', //5
    'y();', //6
    'const s = "// commitwork-exclude-line: not a comment";', //7
    '// commitwork-exclude-end', //8
    '/* commitwork-exclude-start: never closed */', //9
  ].join('\n');
  const { blocks, refused } = parseSource('m.js', src).exclusions;
  assert.deepEqual(blocks.map((b) => [b.startLine, b.endLine, b.scope.join(','), b.reason]), [[1, 3, 'CWE-78', 'fixture runs a fixed command'], [6, 6, '', 'generated']]);
  assert.deepEqual(refused.map((r) => [r.line, r.why]), [[4, 'no reason given after the colon'], [8, 'an end with no open start'], [9, 'never closed: it excludes nothing']]);
});

// ── the tables ──────────────────────────────────────────────────────────────

test('every class rule maps to a CW class with CWEs, and every remediation rule names what it closes and could raise', () => {
  const { byRule, classes } = loadClassTable();
  assert.ok(classes.size >= 10);
  for (const [id, r] of byRule) {
    assert.match(id, /^cw-/);
    assert.ok(classes.has(r.cls), `${id} names class ${r.cls}, which has no manifest`);
  }
  const rem = loadRemediationRules();
  for (const cls of Object.keys(rem.cw)) assert.ok(classes.has(cls), `remediation rule for unknown class ${cls}`);
  for (const [k, r] of [...Object.entries(rem.cw), ...Object.entries(rem.cwe)]) {
    assert.ok(r.closes.length, `${k} closes nothing`);
    for (const x of r.raises) assert.ok(/^CWE-\d+$/.test(x.id) && x.when, `${k} raises without an id and a circumstance`);
  }
  // The table goes through its schema: a rule with no action, or a CWE key that is not one, is refused.
  const bad = join(mkdtempSync(join(tmpdir(), 'cw-rem-')), 'r.json');
  writeFileSync(bad, JSON.stringify({ version: 1, cw: {}, cwe: { 'CWE-79': { closes: ['CWE-79'], raises: [] } } }));
  assert.throws(() => loadRemediationRules(bad), /not a valid remediation rule table/);
  writeFileSync(bad, JSON.stringify({ version: 1, cw: {}, cwe: { xss: { action: 'x', closes: ['CWE-79'], raises: [] } } }));
  assert.throws(() => loadRemediationRules(bad), /not a valid remediation rule table/);
});

// ── the pipeline, over a small git repository ───────────────────────────────

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cw-pipeline-'));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'app.js'), [
    "app.get('/run', handler);", //1
    'function handler(req, res) {', //2
    '  return build(req.query.cmd);', //3
    '}', //4
    'function build(c) {', //5
    "  return exec('sh -c ' + c);", //6
    '}', //7
    'function lonely() {', //8
    "  // commitwork-exclude-next-line[sql-text-assembled]: reviewed, constant table name", //9
    "  return db.query('SELECT * FROM ' + T);", //10
    '}', //11
  ].join('\n'));
  mkdirSync(join(dir, '.commitwork'));
  writeFileSync(join(dir, '.commitwork', 'dismissals.json'), JSON.stringify({ version: 1, dismissals: [
    { rule: 'secrets/generic', file: 'test/**', reason: 'test fixtures hold fake keys' },
    { rule: 'secrets/generic', file: 'old.txt', reason: 'expired one', expires: '2026-01-01' },
    { reason: 'matches everything' },
  ] }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return { dir, base: git(dir, 'rev-parse', 'HEAD') };
}

const result = (ruleId, uri, line, level = 'warning') => ({ ruleId, level, message: { text: ruleId },
  locations: [{ physicalLocation: { artifactLocation: { uri, uriBaseId: '%SRCROOT%' }, ...(line ? { region: { startLine: line } } : {}) } }],
  partialFingerprints: { [FINGERPRINT_KEY]: `${Buffer.from(ruleId + uri).toString('hex').slice(0, 32)}:0` }, properties: {} });
const sarifOf = (results) => ({ version: '2.1.0', runs: [{ tool: { driver: { name: 'commitwork', rules: [...new Set(results.map((r) => r.ruleId))].map((id) => ({ id, properties: { tags: ['security'] } })) } },
  invocations: [{ toolExecutionNotifications: [] }], results, properties: { commitwork: {} } }] });
const ENV = { CW_NOW: '2026-12-15T00:00:00Z' };

test('weaknesses attach to nodes, calls chain them into one finding reachable from the route, and severity is never minted', posix, () => {
  const { dir } = fixtureRepo();
  const sarif = sarifOf([
    result('sast/manifests.semgrep-classes.cw-shell-command-assembled-rust', 'src/app.js', 6, 'error'),
    result('sast/javascript.express.security.audit.express-query', 'src/app.js', 3, 'note'),
    result('sast/manifests.semgrep-classes.cw-sql-text-assembled-js', 'src/app.js', 10),
    result('deps/GHSA-xxxx-xxxx-xxxx', 'package-lock.json', 0),
  ]);
  const { report } = runPipeline(sarif, { repo: dir, env: ENV });
  const pipe = sarif.runs[0].results.map((r) => r.properties.commitwork.pipeline);
  assert.deepEqual(pipe.map((p) => p.node && p.node.name), ['build', 'handler', 'lonely', null]);
  assert.equal(pipe[0].finding, pipe[1].finding, 'handler calls build: one finding');
  assert.notEqual(pipe[0].finding, pipe[2].finding);
  const chain = report.findings.find((f) => f.id === pipe[0].finding);
  assert.equal(chain.level, 'error', 'the highest level among its results, not a new one');
  assert.equal(chain.reachableFrom, 'GET /run');
  assert.match(pipe[0].finding, /^CWF-[0-9a-f]{12}$/);
  assert.equal(pipe[0].cw, 'shell-command-assembled');
  assert.deepEqual(pipe[0].cwe, ['CWE-78']);
  assert.equal(pipe[0].remediation.source, 'cw:shell-command-assembled');
  assert.ok(pipe[0].remediation.raises.length);
  // A rule that asserts no CWE stays unmapped: its name is not read for one.
  assert.equal(pipe[1].cw, null);
  assert.deepEqual(pipe[1].cwe, []);
  assert.equal(pipe[1].remediation, null);
  assert.equal(report.unmapped, 2);
  const rule = sarif.runs[0].tool.driver.rules.find((r) => r.id.endsWith('cw-shell-command-assembled-rust'));
  assert.ok(rule.properties.tags.includes('external/cwe/cwe-78') && rule.properties.tags.includes('cw/shell-command-assembled'));
});

test('an exclusion marker already on the base is accepted; one the change adds is under review and still counts', posix, () => {
  const { dir, base } = fixtureRepo();
  const results = () => [result('sast/manifests.semgrep-classes.cw-sql-text-assembled-js', 'src/app.js', 10), result('sast/manifests.semgrep-classes.cw-shell-command-assembled-rust', 'src/app.js', 6)];
  let sarif = sarifOf(results());
  runPipeline(sarif, { repo: dir, base, env: ENV });
  assert.deepEqual(sarif.runs[0].results[0].suppressions.map((s) => [s.kind, s.status]), [['inSource', 'accepted']]);
  assert.equal(sarif.runs[0].results[1].suppressions, undefined, 'the marker is scoped to the SQL class');
  // The change adds a marker over the shell call.
  const src = readFileSync(join(dir, 'src', 'app.js'), 'utf8').split('\n');
  src.splice(5, 0, '  // commitwork-exclude-next-line: trust me');
  writeFileSync(join(dir, 'src', 'app.js'), src.join('\n'));
  sarif = sarifOf([result('sast/manifests.semgrep-classes.cw-shell-command-assembled-rust', 'src/app.js', 7)]);
  const { report } = runPipeline(sarif, { repo: dir, base, env: ENV });
  assert.equal(sarif.runs[0].results[0].suppressions[0].status, 'underReview');
  assert.equal(report.exclusions.added.length, 1);
  const p = join(dir, 'x.sarif');
  writeFileSync(p, JSON.stringify(sarif));
  const s = readSarifSummary(p);
  assert.deepEqual([s.suppressed.underReview, s.levels.warning], [1, 1], 'under review still counts toward fail-on');
  // A pull request whose base cannot be read: no marker is shown to predate it.
  sarif = sarifOf([result('sast/manifests.semgrep-classes.cw-sql-text-assembled-js', 'src/app.js', 11)]); // one line lower after the insert
  runPipeline(sarif, { repo: dir, base: false, env: ENV });
  assert.equal(sarif.runs[0].results[0].suppressions[0].status, 'underReview');
});

test('a scanned subdirectory: markers the change adds are still seen, and dismissals are read from that directory', posix, () => {
  const root = mkdtempSync(join(tmpdir(), 'cw-pipeline-sub-'));
  git(root, 'init', '-q', '-b', 'main');
  const dir = join(root, 'svc');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.js'), ['function build(c) {', "  return exec('sh -c ' + c);", '}'].join('\n'));
  mkdirSync(join(dir, '.commitwork'));
  writeFileSync(join(dir, '.commitwork', 'dismissals.json'), JSON.stringify({ version: 1, dismissals: [{ rule: 'secrets/generic', file: 'test/**', reason: 'fixtures' }] }));
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  assert.equal(readDismissals(dir, undefined, base).state, 'read', 'the file is read from the scanned directory at the base');
  writeFileSync(join(dir, 'src', 'app.js'), ['function build(c) {', '  // commitwork-exclude-next-line: trust me', "  return exec('sh -c ' + c);", '}'].join('\n'));
  const sarif = sarifOf([result('sast/manifests.semgrep-classes.cw-shell-command-assembled-rust', 'src/app.js', 3)]);
  const { report } = runPipeline(sarif, { repo: dir, base, env: ENV });
  assert.equal(sarif.runs[0].results[0].suppressions[0].status, 'underReview', 'a marker the change adds below the root is not taken as old');
  assert.equal(report.exclusions.added.length, 1);
  // A base git cannot diff against: no marker is shown to predate the change.
  const s2 = sarifOf([result('sast/manifests.semgrep-classes.cw-shell-command-assembled-rust', 'src/app.js', 3)]);
  runPipeline(s2, { repo: dir, base: 'deadbeefdeadbeef', env: ENV });
  assert.equal(s2.runs[0].results[0].suppressions[0].status, 'underReview');
});

test('dismissals come from the base commit, need a reason and a scope, expire, and a change cannot add its own', posix, () => {
  const { dir, base } = fixtureRepo();
  const read = readDismissals(dir, '.commitwork/dismissals.json', base);
  assert.equal(read.from, 'base');
  assert.deepEqual(read.refused.map((r) => r.why), ['needs an id or a file, so it cannot match every finding']);
  const findings = () => sarifOf([result('secrets/generic', 'test/keys.txt', 2), result('secrets/generic', 'old.txt', 1), result('secrets/generic', 'src/app.js', 1)]);
  let sarif = findings();
  const { report } = runPipeline(sarif, { repo: dir, base, env: ENV });
  assert.deepEqual(sarif.runs[0].results.map((r) => (r.suppressions || []).map((s) => `${s.kind}:${s.status}`).join()), ['external:accepted', '', '']);
  assert.equal(report.dismissals.expired.length, 1);
  // The change dismisses src/app.js in its own copy of the file: not read on a pull request.
  writeFileSync(join(dir, '.commitwork', 'dismissals.json'), JSON.stringify({ version: 1, dismissals: [{ file: 'src/app.js', reason: 'mine' }] }));
  sarif = findings();
  runPipeline(sarif, { repo: dir, base, env: ENV });
  assert.equal(sarif.runs[0].results[2].suppressions, undefined);
  sarif = findings();
  runPipeline(sarif, { repo: dir, base: false, env: ENV });
  assert.ok(sarif.runs[0].results.every((r) => !r.suppressions), 'a pull request with no readable base applies no dismissal');
  // On a push there is no base: the branch's own file is the record.
  sarif = findings();
  runPipeline(sarif, { repo: dir, base: null, env: ENV });
  assert.equal(sarif.runs[0].results[2].suppressions[0].kind, 'external');
});

test('the parse cache: a second run lexes nothing unchanged, and a run with no results parses only changed files', posix, () => {
  const { dir, base } = fixtureRepo();
  const cache = mkdtempSync(join(tmpdir(), 'cw-pipeline-cache-'));
  const sarifPath = join(cache, 'r.sarif');
  const once = () => {
    writeFileSync(sarifPath, JSON.stringify(sarifOf([result('sast/x', 'src/app.js', 6)])));
    return runPipelineFiles({ sarifPath, reportDir: join(cache, 'rep'), repo: dir, base, cacheDir: cache, env: ENV });
  };
  const cold = once();
  assert.deepEqual([cold.stages.parse.cache, cold.stages.parse.cached], ['cold', 0]);
  const warm = once();
  assert.equal(warm.stages.parse.cache, 'warm');
  assert.equal(warm.stages.parse.parsed, 0);
  assert.ok(warm.stages.parse.cached >= 1);
  assert.ok(existsSync(join(cache, 'rep', 'pipeline.json')));
  assert.ok(JSON.parse(readFileSync(sarifPath, 'utf8')).runs[0].properties.commitwork.pipeline.stages.chains.ran);
  // No results: stages after the site are not run, and only the files the change touched are read.
  writeFileSync(join(dir, 'src', 'new.js'), '// commitwork-exclude-line\nfunction n() {}\n');
  const { report } = runPipeline(sarifOf([]), { repo: dir, base, env: ENV });
  assert.equal(report.stages.parse.files, 1);
  assert.equal(report.stages.chains.ran, false);
  assert.deepEqual(report.exclusions.refused.map((r) => r.file), ['src/new.js']);
  // A link in the tree is not followed, so it cannot read a file outside it.
  writeFileSync(join(cache, 'outside.js'), 'function secret() {}\n');
  symlinkSync(join(cache, 'outside.js'), join(dir, 'src', 'link.js'));
  const linked = runPipeline(sarifOf([]), { repo: dir, base, env: ENV }).report;
  assert.deepEqual(linked.stages.parse.skippedFiles, [{ file: 'src/link.js', why: 'a symbolic link' }]);
});

// ── the helper ──────────────────────────────────────────────────────────────

test('fail-on counts neither an accepted exclusion nor a dismissal, and ignores a rejected suppression', () => {
  const d = sarifOf([result('a', 'f', 1, 'error'), result('b', 'f', 2, 'error'), result('c', 'f', 3, 'error')]);
  d.runs[0].results[0].suppressions = [{ kind: 'inSource', status: 'accepted' }];
  d.runs[0].results[1].suppressions = [{ kind: 'external', status: 'rejected' }];
  const p = join(mkdtempSync(join(tmpdir(), 'cw-pipeline-sum-')), 'x.sarif');
  writeFileSync(p, JSON.stringify(d));
  const s = readSarifSummary(p);
  assert.deepEqual([s.levels.error, s.suppressed.accepted], [2, 1]);
  assert.equal(decide({ runExit: 0, exportExit: 0, sarif: s, failOn: 'error', failOnUnmeasured: false }).reasons[0], '2 result(s) at level error or above');
});

test('tools leaves out a scanner only when no lane that needs it can run on the checkout', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'cw-pipeline-empty-'));
  const all = await laneTools('fast');
  const gated = await laneTools('fast', empty);
  assert.ok(gated.tools.length < all.tools.length);
  for (const t of gated.tools) assert.ok(all.tools.includes(t));
  // gitleaks has no path gate: it is installed for any checkout.
  assert.ok(gated.tools.includes('gitleaks'));
  assert.ok(gated.gated.some((g) => g.lane === 'actions-zizmor'));
  mkdirSync(join(empty, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(empty, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  assert.ok((await laneTools('fast', empty)).tools.includes('zizmor'), 'a workflow brings zizmor back');
});
