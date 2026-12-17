#!/usr/bin/env node
// bin/semgrep-scanned.mjs — a semgrep run that scanned 0 files measured nothing, so its clean exit is a void.
//
// An ignore file that swallows the tree (commitwork's own .semgrepignore over fixtures/scan-canary/dirty)
// leaves semgrep exiting 0 with results [] and paths.scanned [], which the lane scored as `pass 0`.
// Given the main scan's JSON, this rewrites a measured exit sidecar (0) to ZERO_SCANNED, which the
// sast lane declares unmeasured, and writes <dir>/semgrep-scanned.json naming the count and the
// original exit.
//
//   node bin/semgrep-scanned.mjs <semgrep.json> <semgrep.sarif.exit>
//
// exit: 0 every handled state · 2 usage
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../monitor/lockfile.mjs';
import { isMainModule } from '../lib/is-main.mjs';

export const ZERO_SCANNED = 90;
export const RECORD = 'semgrep-scanned.json';

/** {scanned, state} from a semgrep JSON document; scanned is null when the document does not say. */
export function scannedCount(doc) {
  const s = doc && doc.paths && doc.paths.scanned;
  if (!Array.isArray(s)) return { scanned: null, state: 'unreported' };
  return { scanned: s.length, state: s.length ? 'scanned' : 'zero' };
}

export function main(argv) {
  const [jsonPath, exitPath] = argv;
  if (!jsonPath || !exitPath) { console.error('usage: semgrep-scanned.mjs <semgrep.json> <semgrep.sarif.exit>'); return 2; }
  let doc = null, readError = null;
  try { doc = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) { readError = e.code === 'ENOENT' ? 'absent' : e.message; }
  let exitBefore = null;
  try { const n = Number(readFileSync(exitPath, 'utf8').trim()); if (Number.isInteger(n)) exitBefore = n; } catch { /* absent sidecar: the lane's own unrecorded path handles it */ }
  const { scanned, state } = doc ? scannedCount(doc) : { scanned: null, state: 'unread' };
  const voided = state === 'zero' && exitBefore === 0;
  if (voided) writeAtomic(exitPath, `${ZERO_SCANNED}\n`);
  writeAtomic(join(dirname(exitPath), RECORD), `${JSON.stringify({ scanned, state, exitBefore, exitAfter: voided ? ZERO_SCANNED : exitBefore, readError }, null, 1)}\n`);
  if (voided) console.error(`semgrep-scanned: semgrep scanned 0 files — exit sidecar set to ${ZERO_SCANNED} (unmeasured)`);
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
