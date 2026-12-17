#!/usr/bin/env node
// usage: node bin/deno-lock-osv.mjs <repoDir> <outDir>
// Converts every git-TRACKED deno.lock (an untracked or stale one is never read); outside a git work
// tree, only <repoDir>/deno.lock. Each lock is recorded with its package counts; a lock that hands
// osv-scanner 0 npm packages, or fails to parse, is listed in `unmeasured`.
// exit 0: no deno.lock, or every lock converted (the record still lists 0-package locks as unmeasured)
// exit 1: a lock could not be converted; the record names it and the rest still reach osv-scanner
// exit 2: usage, or the record failed validation and the osv-scanner input was removed

import { readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nowISO } from '../lib/clock.mjs';
import { writeAtomic } from '../monitor/lockfile.mjs';
import { isMainModule } from '../lib/is-main.mjs';
import { scannedGit } from './lib/git-env.mjs';

export const TOOL = 'deno-lock-osv';
export const OSV_INPUT = 'deno-osv-scanner.json';
export const RECORD = 'deno-lock-osv.json';
const SUPPORTED = new Set(['3', '4', '5']);

export function splitNpmKey(key) {
  const bare = String(key).split('_')[0];
  const at = bare.lastIndexOf('@');
  if (at <= 0) return null;
  const name = bare.slice(0, at), version = bare.slice(at + 1);
  if (!name || !version) return null;
  return { name, version };
}

export function convertDenoLock(text) {
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new Error(`deno.lock is not JSON: ${e.message}`); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('deno.lock is not an object');
  const lockVersion = doc.version == null ? null : String(doc.version);
  if (!SUPPORTED.has(lockVersion)) {
    throw new Error(`deno.lock version ${JSON.stringify(doc.version)} is not supported (3, 4, 5 are); refusing to guess its layout`);
  }
  const maps = lockVersion === '3' ? (doc.packages || {}) : doc;
  if (typeof maps !== 'object' || maps === null) throw new Error('deno.lock v3 `packages` is not an object');
  const npmMap = maps.npm == null ? {} : maps.npm;
  const jsrMap = maps.jsr == null ? {} : maps.jsr;
  if (typeof npmMap !== 'object' || Array.isArray(npmMap)) throw new Error('deno.lock `npm` is not an object');
  if (typeof jsrMap !== 'object' || Array.isArray(jsrMap)) throw new Error('deno.lock `jsr` is not an object');
  const seen = new Map();
  for (const key of Object.keys(npmMap)) {
    const p = splitNpmKey(key);
    if (!p) throw new Error(`deno.lock npm key ${JSON.stringify(key)} has no name@version`);
    seen.set(`${p.name}@${p.version}`, p);
  }
  const npm = [...seen.keys()].sort().map((k) => seen.get(k));
  const jsr = Object.keys(jsrMap).sort();
  const remote = doc.remote && typeof doc.remote === 'object' ? Object.keys(doc.remote).length : 0;
  return { lockVersion, npm, jsr, remote };
}

export function osvInput(npm, path = 'deno.lock') {
  return osvInputMany([{ path, npm }]);
}

/** One osv-scanner input holding a result per lock, each named by its repo-relative path. */
export function osvInputMany(locks) {
  return {
    results: locks.filter((l) => l.npm.length).map((l) => ({
      source: { path: l.path, type: 'lockfile' },
      packages: l.npm.map(({ name, version }) => ({ package: { name, version, ecosystem: 'npm' } })),
    })),
  };
}

/** Repo-relative paths of the deno.lock files git tracks, or null when repoDir is not in a git work tree. */
export function trackedLocks(repoDir) {
  const r = scannedGit(repoDir, ['ls-files', '-z', '--', ':(glob)**/deno.lock']);
  if (r.error || r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean).sort();
}

function convertOne(repoDir, rel) {
  const entry = { path: rel, lockVersion: null, npm: 0, jsr: 0, remote: 0, state: 'error', error: null };
  let text;
  try { text = readFileSync(join(repoDir, ...rel.split('/')), 'utf8'); } catch (e) { entry.error = `unreadable: ${e.message}`; return { entry, npm: [], jsr: [] }; }
  try {
    const c = convertDenoLock(text);
    Object.assign(entry, { lockVersion: c.lockVersion, npm: c.npm.length, jsr: c.jsr.length, remote: c.remote, state: c.npm.length ? 'scanned' : 'zero' });
    return { entry, npm: c.npm, jsr: c.jsr };
  } catch (e) { entry.error = e.message; return { entry, npm: [], jsr: [] }; }
}

function main(argv) {
  const [repoArg, outArg] = argv;
  if (!repoArg || !outArg) { console.error('usage: deno-lock-osv.mjs <repoDir> <outDir>'); return 2; }
  const repoDir = resolve(repoArg);
  const outDir = resolve(outArg);
  const inputPath = join(outDir, OSV_INPUT);
  const recordPath = join(outDir, RECORD);
  rmSync(inputPath, { force: true });
  const tracked = trackedLocks(repoDir);
  const discovery = tracked ? 'git-tracked' : 'root-only';
  const paths = tracked ?? (existsSync(join(repoDir, 'deno.lock')) ? ['deno.lock'] : []);
  if (!paths.length) return 0;

  const converted = paths.map((rel) => convertOne(repoDir, rel));
  const locks = converted.map((c) => c.entry);
  const errors = locks.filter((l) => l.error).map((l) => `${l.path}: ${l.error}`);
  const versions = [...new Set(locks.map((l) => l.lockVersion).filter(Boolean))];
  const record = {
    tool: TOOL, generatedAt: nowISO(), discovery, lockVersion: versions.length === 1 ? versions[0] : null,
    npm: locks.reduce((n, l) => n + l.npm, 0), jsr: [...new Set(converted.flatMap((c) => c.jsr))].sort(), jsrUnscanned: true,
    remote: locks.reduce((n, l) => n + l.remote, 0), written: null, error: errors.length ? errors.join('; ') : null,
    locks, unmeasured: locks.filter((l) => l.state !== 'scanned').map((l) => l.path),
  };
  const withNpm = converted.filter((c) => c.npm.length).map((c) => ({ path: c.entry.path, npm: c.npm }));
  if (withNpm.length) {
    mkdirSync(outDir, { recursive: true });
    writeAtomic(inputPath, JSON.stringify(osvInputMany(withNpm), null, 1) + '\n');
    record.written = OSV_INPUT;
  }
  writeAtomic(recordPath, JSON.stringify(record, null, 1) + '\n', { mkdir: true });
  const here = dirname(fileURLToPath(import.meta.url));
  const v = spawnSync(process.execPath, [join(here, 'validate-artifact.mjs'), TOOL, recordPath], { encoding: 'utf8' });
  if (v.status !== 0) {
    process.stderr.write(v.stderr || '');
    console.error(`${TOOL}: refusing to publish a record that does not match its schema`);
    rmSync(inputPath, { force: true });
    return 2;
  }
  for (const l of locks) {
    console.error(l.error ? `${TOOL}: ${l.path}: ${l.error} — its npm packages NOT scanned`
      : `${TOOL}: ${l.path} v${l.lockVersion}: ${l.npm} npm package(s) handed to osv-scanner${l.npm ? '' : ' — UNMEASURED'}; ${l.jsr} jsr and ${l.remote} remote module(s) unscanned (no OSV ecosystem)`);
  }
  return errors.length ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
