#!/usr/bin/env node
// bin/osv-lockfiles.mjs — which tracked lockfiles deps-osv actually measured, and with how many packages.
//
// osv-scanner walks the tree and logs `Scanned /src/<path> file and found N packages` per file it
// extracted; deno.lock reaches it through bin/deno-lock-osv.mjs. A tracked lockfile it never read,
// or read with 0 packages, was not measured, and an untracked one it did read is not this commit's.
// Writes <reportDir>/osv-lockfiles.json; when anything tracked is unmeasured and osv-scanner's own
// exit was measured (0/1), rewrites osv.sarif.exit to UNMEASURED_LOCK, which deps-osv declares.
//
//   node bin/osv-lockfiles.mjs <repoDir> <reportDir>
//
// exit: 0 every handled state · 2 usage
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve, basename } from 'node:path';
import { writeAtomic } from '../monitor/lockfile.mjs';
import { isMainModule } from '../lib/is-main.mjs';

export const UNMEASURED_LOCK = 91;
export const RECORD = 'osv-lockfiles.json';
// Lockfiles osv-scanner extracts itself; deno.lock is handled through the converter's record.
export const LOCK_NAMES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock',
  'Cargo.lock', 'Gemfile.lock', 'composer.lock', 'poetry.lock', 'Pipfile.lock', 'uv.lock', 'pdm.lock',
  'pubspec.lock', 'mix.lock', 'packages.lock.json', 'gradle.lockfile', 'gemfile.lock'];

/** {path: packages} from osv-scanner's log, paths made relative to the /src mount. */
export function scannedFromLog(text) {
  const out = new Map();
  for (const m of String(text).matchAll(/^Scanned (\S+) file and found (\d+) packages?/gm)) {
    const p = m[1].startsWith('/src/') ? m[1].slice(5) : m[1];
    out.set(p, (out.get(p) || 0) + Number(m[2]));
  }
  return out;
}

export function trackedLockfiles(repoDir) {
  const specs = [...LOCK_NAMES, 'deno.lock'].map((n) => `:(glob)**/${n}`);
  const r = spawnSync('git', ['-C', repoDir, 'ls-files', '-z', '--', ...specs], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean).sort();
}

/** The ledger: one row per tracked lockfile, plus what osv read that git does not track. */
export function ledger({ tracked, scanned, deno }) {
  const denoLocks = new Map(((deno && deno.locks) || []).map((l) => [l.path, l]));
  const rows = tracked.map((path) => {
    if (basename(path) === 'deno.lock') {
      const l = denoLocks.get(path);
      if (!l) return { path, via: 'deno-lock-osv', packages: null, state: 'unread' };
      return { path, via: 'deno-lock-osv', packages: l.npm, state: l.state === 'scanned' ? 'scanned' : l.state };
    }
    if (!scanned.has(path)) return { path, via: 'osv-scanner', packages: null, state: 'unread' };
    const n = scanned.get(path);
    return { path, via: 'osv-scanner', packages: n, state: n > 0 ? 'scanned' : 'zero' };
  });
  const trackedSet = new Set(tracked);
  const untrackedRead = [...scanned.keys()].filter((p) => LOCK_NAMES.includes(basename(p)) && !trackedSet.has(p)).sort();
  return { rows, untrackedRead, unmeasured: rows.filter((r) => r.state !== 'scanned').map((r) => r.path) };
}

export function main(argv) {
  const [repoArg, reportArg] = argv;
  if (!repoArg || !reportArg) { console.error('usage: osv-lockfiles.mjs <repoDir> <reportDir>'); return 2; }
  const repoDir = resolve(repoArg), reportDir = resolve(reportArg);
  const read = (f) => { try { return readFileSync(join(reportDir, f), 'utf8'); } catch { return null; } };
  const tracked = trackedLockfiles(repoDir);
  const log = read('osv.log');
  let deno = null;
  try { deno = JSON.parse(read(join('deno-osv', 'deno-lock-osv.json')) ?? 'null'); } catch { deno = null; }
  const exitBefore = (() => { const n = Number(String(read('osv.sarif.exit') ?? '').trim()); return read('osv.sarif.exit') !== null && Number.isInteger(n) ? n : null; })();
  const rec = { discovery: tracked ? 'git-tracked' : 'not-a-git-work-tree', logRead: log !== null, exitBefore, exitAfter: exitBefore };
  if (tracked) Object.assign(rec, ledger({ tracked, scanned: scannedFromLog(log ?? ''), deno }));
  else Object.assign(rec, { rows: [], untrackedRead: [], unmeasured: [] });
  if (rec.unmeasured.length && log !== null && (exitBefore === 0 || exitBefore === 1)) {
    writeAtomic(join(reportDir, 'osv.sarif.exit'), `${UNMEASURED_LOCK}\n`);
    rec.exitAfter = UNMEASURED_LOCK;
  }
  writeAtomic(join(reportDir, RECORD), `${JSON.stringify(rec, null, 1)}\n`);
  for (const r of rec.rows || []) console.error(`osv-lockfiles: ${r.path}: ${r.state}${r.packages != null ? ` (${r.packages} packages)` : ''}`);
  if (rec.exitAfter === UNMEASURED_LOCK) console.error(`osv-lockfiles: ${rec.unmeasured.length} tracked lockfile(s) unmeasured — exit sidecar set to ${UNMEASURED_LOCK}`);
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
