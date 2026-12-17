#!/usr/bin/env node
// bin/canary-selftest.mjs — run the secrets and SAST lanes on a copy of the dirty scan canary and require
// every plant EXPECTED.json lists for them to be found. A gate whose lanes miss a known plant, or
// could not run, has no clean result worth trusting.
//
// The copy lives outside this repository, as its own git work tree, so commitwork's .semgrepignore
// (which excludes the dirty canary from self-scans) cannot swallow it and git-mode scanners have history.
//
//   node bin/canary-selftest.mjs [--json]
//
// env, read at call time: CW_CANARY_DIR (canary root holding EXPECTED.json and dirty/), CW_CANARY_LANES
//   (comma list of checks to run, default secrets-gitleaks,sast), CW_CANARY_REPORT (keep the reports there)
// exit: 0 every plant found · 1 a plant was missed · 3 a lane could not run · 2 usage
import { readFileSync, cpSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main.mjs';
import { scannedGit } from './lib/git-env.mjs';
import { readSarif } from '../monitor/sarif-read.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
// Plant lane (EXPECTED.json) → the check that must find it, and how its report is read.
export const LANES = {
  'secrets-gitleaks': { plantLane: 'secrets', report: 'gitleaks.json', read: gitleaksHits },
  sast: { plantLane: 'sast', report: 'semgrep.sarif', read: sarifHits },
};

const slash = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

/** [{file, start, end}] from a gitleaks JSON report. */
export function gitleaksHits(path) {
  return JSON.parse(readFileSync(path, 'utf8')).map((f) => ({ file: slash(f.File), start: f.StartLine, end: f.EndLine || f.StartLine }));
}

/** [{file, start, end}] from a SARIF report; a void document throws, so the lane reads as could-not-run. */
export function sarifHits(path) {
  const doc = readSarif(path);
  if (doc.state !== 'ok') throw new Error(`${path}: ${doc.state} — ${doc.reason}`);
  const out = [];
  for (const r of doc.results) {
    const loc = r.locations && r.locations[0] && r.locations[0].physicalLocation;
    if (!loc || !loc.artifactLocation) continue;
    const reg = loc.region || {};
    out.push({ file: slash(decodeURIComponent(loc.artifactLocation.uri)), start: reg.startLine || 0, end: reg.endLine || reg.startLine || 0 });
  }
  return out;
}

/** A plant is found when a hit in its file covers a line holding one of its mustMatch strings. */
export function matchPlants(plants, hits, readLines) {
  return plants.map((p) => {
    const rel = p.file.replace(/^dirty\//, '');
    const lines = readLines(rel);
    const want = new Set();
    lines.forEach((l, i) => { if ((p.mustMatch || []).some((m) => l.includes(m))) want.add(i + 1); });
    const found = hits.some((h) => h.file === rel && [...want].some((n) => n >= h.start && n <= Math.max(h.end, h.start)));
    return { id: p.id, file: rel, found, plantLines: [...want] };
  });
}

function git(cwd, ...args) {
  return scannedGit(cwd, ['-c', 'user.name=canary', '-c', 'user.email=canary@invalid', '-c', 'commit.gpgsign=false', ...args]);
}

export function selftest({ canaryDir = process.env.CW_CANARY_DIR || join(ROOT, 'fixtures', 'scan-canary'),
  lanes = (process.env.CW_CANARY_LANES || 'secrets-gitleaks,sast').split(',').filter(Boolean),
  keep = process.env.CW_CANARY_REPORT || '' } = {}) {
  const expected = JSON.parse(readFileSync(join(canaryDir, 'EXPECTED.json'), 'utf8'));
  const work = mkdtempSync(join(tmpdir(), 'cw-canary-selftest-'));
  const tree = join(work, 'dirty');
  const result = { lanes: [], ok: true, couldNotRun: false };
  try {
    cpSync(join(canaryDir, 'dirty'), tree, { recursive: true });
    for (const step of [['init', '-q'], ['add', '-A', '-f'], ['commit', '-qm', 'canary']]) {
      const r = git(tree, ...step);
      if (r.status !== 0) throw new Error(`git ${step[0]} in the canary copy failed: ${r.stderr.trim()}`);
    }
    for (const id of lanes) {
      const spec = LANES[id];
      if (!spec) throw new Error(`no plant reader for lane ${id}`);
      const rd = keep ? join(keep, id) : join(work, `rpt-${id}`);
      mkdirSync(rd, { recursive: true });
      spawnSync(process.execPath, [join(ROOT, 'bin', 'commitwork.mjs'), 'run', id, '--manifest', 'security-baseline', '--repo', tree],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CW_REPORT_DIR: rd } });
      let status = null;
      try { status = JSON.parse(readFileSync(join(rd, 'checks-status.json'), 'utf8')).find((c) => c.check === id) || null; } catch { status = null; }
      const plants = expected.dirty.plants.filter((p) => p.lane === spec.plantLane);
      const row = { lane: id, status: status ? status.status : 'missing', reason: status ? status.reason : 'no checks-status.json', plants: [] };
      if (!plants.length) { row.reason = `EXPECTED.json lists no ${spec.plantLane} plants: nothing to measure`; row.couldNotRun = true; result.couldNotRun = true; result.ok = false; }
      else if (!status || status.status !== 'pass' || !existsSync(join(rd, spec.report))) {
        row.couldNotRun = true; result.couldNotRun = true; result.ok = false;
      } else {
        let hits = null;
        try { hits = spec.read(join(rd, spec.report)); } catch (e) { row.reason = e.message; }
        if (!hits) { row.couldNotRun = true; result.couldNotRun = true; result.ok = false; }
        else {
          row.plants = matchPlants(plants, hits, (rel) => readFileSync(join(tree, rel), 'utf8').split(/\r?\n/));
          if (row.plants.some((p) => !p.found)) result.ok = false;
        }
      }
      result.lanes.push(row);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return result;
}

function main(argv) {
  if (argv.some((a) => a !== '--json')) { console.error('usage: canary-selftest.mjs [--json]'); return 2; }
  let r;
  try { r = selftest(); } catch (e) { console.error(`canary-selftest: could not run — ${e.message}`); return 3; }
  if (argv.includes('--json')) console.log(JSON.stringify(r, null, 1));
  for (const l of r.lanes) {
    if (l.couldNotRun) { console.error(`canary-selftest: ${l.lane}: could not run (${l.status}: ${l.reason})`); continue; }
    for (const p of l.plants) console.error(`canary-selftest: ${l.lane}: ${p.found ? 'found ' : 'MISSED'} ${p.id} (${p.file})`);
  }
  return r.couldNotRun ? 3 : r.ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
