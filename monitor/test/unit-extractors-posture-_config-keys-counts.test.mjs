// counts of config-keys findings from a JSON report (monitor/extractors/posture.mjs _configKeysCounts):
// severity from the row, a void as nosrc with its reason, and a partial read carried, never dropped
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _configKeysCounts } from '../extractors/posture.mjs';

const write = (doc) => {
  const dir = mkdtempSync(join(tmpdir(), '_configKeysCounts-'));
  writeFileSync(join(dir, 'config-keys.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
  return dir;
};
const row = (over) => ({ rule: 'config-unknown-key-workflow', path: '.github/workflows/ci.yml', key: 'permisions', pointer: '/permisions',
  suggestion: 'permissions', sev: 'med', cwe: 'CWE-1188', detail: 'GitHub Actions does not recognise "permisions"', ...over });

test('absent report is null, empty is nosrc, a foreign tool is unparseable', () => {
  assert.equal(_configKeysCounts(mkdtempSync(join(tmpdir(), '_configKeysCounts-')), 'config-keys.json'), null);
  assert.equal(_configKeysCounts(write(''), 'config-keys.json').nosrc, true);
  assert.equal(_configKeysCounts(write({ tool: 'actions-gaps', summary: {}, findings: [] }), 'config-keys.json').unparseable, true);
});

test('rows count by their own severity and carry key and pointer', () => {
  const r = _configKeysCounts(write({ tool: 'config-keys', summary: { filesScanned: 2, partial: false },
    findings: [row(), row({ rule: 'config-unknown-key-package', path: 'package.json', key: 'engine', pointer: '/engine', suggestion: 'engines', sev: 'low' })] }), 'config-keys.json');
  assert.equal(r.med, 1);
  assert.equal(r.low, 1);
  assert.equal(r.total, 2);
  assert.equal(r.filesScanned, 2);
  assert.equal(r.partial, undefined);
  assert.deepEqual(r.byRule, { 'config-unknown-key-workflow': { count: 1, sev: 'med' }, 'config-unknown-key-package': { count: 1, sev: 'low' } });
});

test('a void report is nosrc with its reason, not a clean zero', () => {
  const r = _configKeysCounts(write({ tool: 'config-keys', summary: { filesScanned: 0, void: true, voidReason: 'none could be parsed' }, findings: [] }), 'config-keys.json');
  assert.equal(r.nosrc, true);
  assert.equal(r.nosrcReason, 'none could be parsed');
});

test('a partial read is carried beside the counts', () => {
  const r = _configKeysCounts(write({ tool: 'config-keys', summary: { filesScanned: 1, partial: true, unparseable: 1, unreadable: 0, skipped: 0, linksNotFollowed: [] }, findings: [] }), 'config-keys.json');
  assert.equal(r.total, 0);
  assert.equal(r.partial.unparseable, 1);
  assert.match(r.partial.note, /floor/);
});
