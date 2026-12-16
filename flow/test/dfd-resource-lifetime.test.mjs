// A resource-lifetime result is drawn as what it leaves held, never as untrusted input reaching a sink
// (flow/dfd-adapter.mjs heldOf, fromCodeFlows, issuesFromRecords; flow/dfd-rescan.mjs pairsOfRecord;
// flow/dfd-coverage-adapter.mjs traceHops; flow/dfd-cli.mjs --codeql, --issues, --taint-only,
// --scanner-only). Before this, a file left open was an "unclassified sink" of impact medium, so a
// leak read as a path from an input nobody traced to a harm nobody named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDfd, threatPaths, pathStates, subgraph, taintOnly, scannerOnly } from '../../lib/dfd.mjs';
import { lifetimeSev } from '../../monitor/extractors.mjs';
import { fromCodeFlows, heldOf, isLifetimeRule, isLifetimeQuestion } from '../dfd-adapter.mjs';
import { pairsOfRecord, diffCodeFlows } from '../dfd-rescan.mjs';
import { traceHops } from '../dfd-coverage-adapter.mjs';
import { main } from '../dfd-cli.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GOLDEN = join(ROOT, 'monitor/test/fixtures/lane-capability/lintLifetime/lifetime.sarif');
const ID = 'manifests.semgrep-lifetime.cw-';
const at = (file, line, expr = null) => ({ file, line, expr });
const placed = (rule, file, line) => ({ repo: 'shop', rule, file, reachability: 'reachability_unknown', path: null, ...(line === undefined ? {} : { line }) });
const routed = (rule, ...steps) => ({ repo: 'shop', rule, file: steps[0].file, line: steps[0].line, reachability: 'reachable',
  path: { steps: steps.length, flows: 1, source: steps[0], sink: steps[steps.length - 1], trace: steps } });
const arrows = (m) => m.flows.map((f) => `${f.from} -> ${f.to} [${f.label}]`);
const io = () => { const out = []; const err = []; return { out, err, stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } }; };
/** Nothing about the drawing says an input arrived or a sink was reached. */
const noTaint = (m) => {
  assert.ok(!m.nodes.some((n) => /^(input|sink):/.test(n.id) || n.impact !== undefined || /unclassified sink|not traced/.test(n.label)), JSON.stringify(m.nodes));
  assert.ok(!(m.groups || []).some((g) => g.boundary === 'trust'));
  assert.deepEqual(threatPaths(m).paths, []);
  assert.deepEqual(pathStates(m).impacts, []);
  assert.deepEqual(validateDfd(m).errors, []);
};

test('the real lint-resource-lifetime SARIF is drawn as two held resources and one open question', async () => {
  // arrange
  const a = io(); const b = io();
  const page = join(mkdtempSync(join(tmpdir(), 'flow-dfd-lifetime-')), 'page.html');
  // act
  const code = await main(['--codeql', GOLDEN, '--issues', '--emit', 'model'], a);
  const drawn = await main(['--codeql', GOLDEN, '--fonts', 'none', '--out', page], b);
  // assert
  assert.equal(code, 0, a.err.join(''));
  const m = JSON.parse(a.out.join(''));
  assert.deepEqual(m.nodes.map((n) => [n.id, n.kind, n.unknown === true]), [
    ['code:lintLifetime:src/Report.cs', 'process', false],
    ['held:lintLifetime:src/Report.cs:7', 'store', false],
    ['held:lintLifetime:src/Report.cs:16', 'external', true],
    ['code:lintLifetime:src/loader.py', 'process', false],
    ['held:lintLifetime:src/loader.py:2', 'store', false],
  ]);
  assert.deepEqual(m.flows.map((f) => [f.label, f.evidence.method]), [
    ['opened, never released', 'pattern'], ['subscribed, leak undetermined', 'pattern'], ['opened, an earlier exit skips the release', 'pattern']]);
  noTaint(m);
  // one issue per result, by the engine that made it, and the question is not one of the findings
  assert.deepEqual(m.findings.map((f) => [f.at.node, f.source.tool, f.status, f.note || null]), [
    ['code:lintLifetime:src/Report.cs', 'opengrep', 'undetermined', null],
    ['code:lintLifetime:src/Report.cs', 'opengrep', 'undetermined', 'A question, not a finding: this file cannot say whether it leaks.'],
    ['code:lintLifetime:src/loader.py', 'opengrep', 'undetermined', null],
  ]);
  assert.equal(drawn, 0, b.err.join(''));
  assert.match(b.out.join(''), /; 3 resource-lifetime result\(s\) drawn as what is left held, 1 of them undetermined\n$/);
  assert.doesNotMatch(readFileSync(page, 'utf8'), /input not traced|unclassified sink|Untrusted input/);
});

test('a leak with a code flow shows the opening and the exit that skips the release', () => {
  // arrange
  const records = [
    routed(`${ID}release-skipped-python`, at('load.py', 3), at('load.py', 4)),
    routed(`${ID}release-skipped-python`, at('load.py', 3), at('load.py', 6), at('load.py', 9)),
    routed(`${ID}subscription-never-removed-ts`, at('app.tsx', 2), at('app.tsx', 8)),
  ];
  // act
  const m = fromCodeFlows(records);
  // assert
  assert.deepEqual(arrows(m), [
    'code:shop:load.py -> held:shop:load.py:3 [opened at line 3]',
    'code:shop:load.py -> held:shop:load.py:3 [leaves at line 4 without release]',
    'code:shop:load.py -> held:shop:load.py:3 [leaves at line 9 without release]',
    'code:shop:app.tsx -> held:shop:app.tsx:2 [subscribed at line 2]',
    'code:shop:app.tsx -> held:shop:app.tsx:2 [leaves at line 8 still subscribed]',
  ]);
  assert.deepEqual(m.flows[0].evidence.refs, [`${ID}release-skipped-python load.py:3 -> load.py:4`, `${ID}release-skipped-python load.py:3 -> load.py:9`]);
  noTaint(m);
});

test('a leak through --codeql keeps the code flow a SARIF result carries, and its issue names the engine that wrote it', async () => {
  // arrange
  const doc = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  const hit = doc.runs[0].results.find((r) => r.ruleId.endsWith('release-skipped-python'));
  const step = (startLine) => ({ location: { physicalLocation: { artifactLocation: { uri: 'src/loader.py' }, region: { startLine } } } });
  hit.codeFlows = [{ threadFlows: [{ locations: [step(2), step(4)] }] }];
  doc.runs[0].results = [hit];
  doc.runs[0].tool.driver.name = 'Pathfinder';
  const file = join(mkdtempSync(join(tmpdir(), 'flow-dfd-lifetime-')), 'lifetime.sarif');
  writeFileSync(file, JSON.stringify(doc));
  const a = io();
  // act
  const code = await main(['--codeql', file, '--issues', '--emit', 'model'], a);
  // assert
  assert.equal(code, 0, a.err.join(''));
  const m = JSON.parse(a.out.join(''));
  assert.deepEqual(m.flows.map((f) => f.label), ['opened at line 2', 'leaves at line 4 without release']);
  assert.equal(m.findings[0].source.tool, 'Pathfinder');
  noTaint(m);
});

test('a leak with one step, or with no line, is drawn at its place', () => {
  // arrange
  const records = [routed(`${ID}acquire-never-released-go`, at('a.go', 5)), placed(`${ID}lent-never-released-java`, 'B.java')];
  // act
  const m = fromCodeFlows(records);
  // assert
  assert.deepEqual(arrows(m), ['code:shop:a.go -> held:shop:a.go:5 [opened, never released]', 'code:shop:B.java -> held:shop:B.java [opened, never released]']);
  noTaint(m);
});

test('with functions placed, the opening and the exit sit in their own functions, and the hops and pairs named elsewhere are the ones drawn', () => {
  // arrange
  const functionOf = (file, line) => ({ name: line < 10 ? 'open' : 'use', kind: 'function' });
  const r = routed(`${ID}release-skipped-python`, at('load.js', 3, 'open(p)'), at('load.js', 12, 'return'));
  // act
  const m = fromCodeFlows([r], { functionOf });
  const hops = traceHops(r, functionOf);
  const { patch } = diffCodeFlows([r], [], { commit: 'aaaaaaa1', covered: ['load.js'] });
  // assert
  assert.deepEqual(m.flows.map((f) => f.from), ['fn:shop:load.js#open', 'fn:shop:load.js#use']);
  assert.deepEqual(hops.map(({ from, to, a, b }) => [from, to, a.line, b.line]), m.flows.map((f) => [f.from, f.to, 3, 12]));
  assert.deepEqual(pairsOfRecord(r), [{ from: 'code:shop:load.js', to: 'held:shop:load.js:3' }]);
  assert.deepEqual(validateDfd({ ...fromCodeFlows([r]), patches: [patch] }).errors, []);
});

test('every rule in manifests/semgrep-lifetime is recognised, and the ones the lane grades undetermined are questions here too', () => {
  // arrange
  const dir = process.env.CW_SEMGREP_LIFETIME || join(ROOT, 'manifests/semgrep-lifetime');
  const ids = readdirSync(dir).flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/^\s*-\s*id:\s*(\S+)/gm)].map((x) => x[1]));
  // act
  const missed = ids.filter((id) => !isLifetimeRule(id) || !isLifetimeRule(`any.prefix.${id}`));
  const differ = ids.filter((id) => isLifetimeQuestion(id) !== (lifetimeSev(id, 'low') === 'undetermined'));
  // assert
  assert.ok(ids.length > 0);
  assert.deepEqual([missed, differ], [[], []]);
});

test('a taint rule is still drawn as taint beside a leak in the same file, and only its own path reaches an impact', () => {
  // arrange: the third rule names a release and is not one of the lifetime rules
  const taint = [routed('py/sql-injection', at('load.py', 1, 'argv'), at('load.py', 7, 'q')), routed('py/release-skipped-check', at('load.py', 1, 'argv'), at('load.py', 8, 'x'))];
  const leak = routed(`${ID}release-skipped-python`, at('load.py', 3), at('load.py', 4));
  // act
  const alone = fromCodeFlows(taint);
  const both = fromCodeFlows([...taint, leak]);
  // assert
  assert.equal(heldOf(taint[0]), null);
  assert.equal(heldOf(taint[1]), null);
  assert.deepEqual(arrows(alone), [
    'input:shop:load.py:1 -> code:shop:load.py [argv]',
    'code:shop:load.py -> sink:shop:database query [q (py/sql-injection)]',
    'code:shop:load.py -> sink:shop:unclassified sink [x (py/release-skipped-check)]',
  ]);
  assert.deepEqual(both.flows.slice(0, 3), alone.flows);
  assert.deepEqual(threatPaths(both).paths, threatPaths(alone).paths);
  assert.deepEqual(pathStates(both).impacts, pathStates(alone).impacts);
  assert.equal(pathStates(alone).impacts.length, 2);
  assert.equal(pathStates(both).byFlow[4], null);
  // a leak is not taint, and it is something a scanner reported
  assert.deepEqual(subgraph(both, taintOnly).flows, alone.flows);
  assert.equal(subgraph(both, scannerOnly).flows.length, 5);
});

test('--taint-only refuses a scan that holds only leaks, and --scanner-only draws it', async () => {
  // arrange
  const a = io(); const b = io();
  // act
  const refused = await main(['--codeql', GOLDEN, '--taint-only', '--emit', 'model'], a);
  const kept = await main(['--codeql', GOLDEN, '--scanner-only', '--emit', 'model'], b);
  // assert
  assert.equal(refused, 22);
  assert.match(a.err.join(''), /the model holds no traced flow/);
  assert.equal(kept, 0);
  assert.equal(JSON.parse(b.out.join('')).flows.length, 3);
});
