// The canary self-test fails when a lane misses a plant or could not run; it passes only on real hits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchPlants, gitleaksHits, sarifHits, LANES } from '../canary-selftest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CANARY = join(HERE, '..', '..', 'fixtures', 'scan-canary');
const EXPECTED = JSON.parse(readFileSync(join(CANARY, 'EXPECTED.json'), 'utf8'));
const lines = (rel) => readFileSync(join(CANARY, 'dirty', rel), 'utf8').split(/\r?\n/);
const plantsFor = (lane) => EXPECTED.dirty.plants.filter((p) => p.lane === lane);
const lineOf = (rel, needle) => lines(rel).findIndex((l) => l.includes(needle)) + 1;

test('every lane the self-test runs has plants in EXPECTED.json', () => {
  for (const spec of Object.values(LANES)) assert.ok(plantsFor(spec.plantLane).length > 0, spec.plantLane);
});

test('a hit covering each plant line finds every plant', () => {
  const plants = plantsFor('sast');
  const hits = plants.map((p) => { const n = lineOf(p.file.replace(/^dirty\//, ''), p.mustMatch[0]); return { file: p.file.replace(/^dirty\//, ''), start: n, end: n }; });
  assert.ok(matchPlants(plants, hits, lines).every((r) => r.found));
});

test('refusal: no hits, a hit in another file, or a hit on another line misses the plant', () => {
  const plants = plantsFor('secrets');
  assert.ok(matchPlants(plants, [], lines).every((r) => !r.found));
  assert.ok(matchPlants(plants, [{ file: 'src/injection.mjs', start: 1, end: 999 }], lines).every((r) => !r.found));
  assert.ok(matchPlants(plants, [{ file: 'src/secrets.mjs', start: 1, end: 1 }], lines).every((r) => !r.found));
});

test('readers take gitleaks JSON and SARIF to file + line ranges', () => {
  const d = mkdtempSync(join(tmpdir(), 'cw-canary-readers-'));
  try {
    const w = (n, v) => { writeFileSync(join(d, n), typeof v === 'string' ? v : JSON.stringify(v)); return join(d, n); };
    assert.deepEqual(gitleaksHits(w('g.json', [{ File: 'src\\secrets.mjs', StartLine: 4 }])), [{ file: 'src/secrets.mjs', start: 4, end: 4 }]);
    const s = { runs: [{ results: [{ locations: [{ physicalLocation: { artifactLocation: { uri: 'src/injection.mjs' }, region: { startLine: 3, endLine: 5 } } }] }] }] };
    assert.deepEqual(sarifHits(w('s.sarif', s)), [{ file: 'src/injection.mjs', start: 3, end: 5 }]);
    // a runs-less or empty document is a void, never zero hits
    assert.throws(() => sarifHits(w('husk.sarif', {})), /never-ran/);
    assert.throws(() => sarifHits(w('empty.sarif', '')), /empty/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
