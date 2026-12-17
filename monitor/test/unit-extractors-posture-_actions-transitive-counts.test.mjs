// Reads an actions-transitive report into per-severity counts (monitor/extractors/posture.mjs
// _actionsTransitiveCounts): a void and a not-applicable report are nosrc with their reason, never a
// clean zero; a partial walk is carried as a floor; rows keep their chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _actionsTransitiveCounts } from '../extractors/posture.mjs';

const FILE = 'actions-transitive.json';
const read = (report) => {
  const dir = mkdtempSync(join(tmpdir(), '_actionsTransitiveCounts-'));
  try {
    if (report !== undefined) writeFileSync(join(dir, FILE), typeof report === 'string' ? report : JSON.stringify(report));
    return _actionsTransitiveCounts(dir, FILE);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const row = (over) => ({ rule: 'transitive-unpinned-uses', path: '.github/workflows/ci.yml', sev: 'high', cwe: 'CWE-829',
  chain: ['o/a@' + 'a'.repeat(40), 'o/b@v1'], topLevelSha: true, detail: 'pinned to v1', ...over });

test('absent is null, empty is nosrc, junk is unparseable', () => {
  assert.equal(read(undefined), null);
  assert.equal(read('').nosrc, true);
  assert.equal(read('{').unparseable, true);
  assert.equal(read({ tool: 'actions-gaps', summary: {}, findings: [] }).unparseable, true);
});

test('a void (nothing fetched) is nosrc with its reason, never a clean zero', () => {
  const r = read({ tool: 'actions-transitive', summary: { findings: 0, byRule: {}, filesScanned: 0, void: true, voidReason: 'none of the 2 referenced action(s) could be fetched (gh is not on PATH)' }, findings: [] });
  assert.equal(r.nosrc, true);
  assert.match(r.reason, /could be fetched/);
  assert.equal(r.total, 0);
});

test('not applicable is nosrc with the lane\'s reason', () => {
  const r = read({ tool: 'actions-transitive', summary: { findings: 0, byRule: {}, filesScanned: 0, void: false, applicable: false, notApplicableReason: 'nothing transitive to walk' }, findings: [] });
  assert.equal(r.nosrc, true);
  assert.equal(r.reason, 'nothing transitive to walk');
});

test('rows count by severity and keep their chain; a partial walk is a floor', () => {
  const r = read({ tool: 'actions-transitive',
    summary: { findings: 2, byRule: {}, filesScanned: 3, void: false, partial: true, partialReasons: ['1 branch(es) of the walk unmeasured'] },
    findings: [row(), row({ rule: 'transitive-node-eol', sev: 'low', cwe: 'CWE-1104' })] });
  assert.equal(r.high, 1);
  assert.equal(r.low, 1);
  assert.equal(r.total, 2);
  assert.equal(r.filesScanned, 3);
  assert.match(r.partial.note, /floor/);
  assert.ok(Array.isArray(r.findings), 'the schema-built rows ride beside the counts');
  const unpinned = r.findings.find((f) => f.rule === 'transitive-unpinned-uses');
  assert.equal(unpinned.chain, `o/a@${'a'.repeat(40)} > o/b@v1`);
  assert.equal(unpinned.file, '.github/workflows/ci.yml');
  assert.equal(unpinned.line, undefined, 'identity never carries a line');
});
