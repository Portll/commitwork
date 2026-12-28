#!/usr/bin/env node
// Published advisories against the versions container/requirements.txt pins, from OSV.
// Dependabot cannot fix this file: semgrep pins some packages below their fixed releases, and it does
// not read container/overrides.txt.
//
// usage: node container/lock-advisories.mjs          report
//        node container/lock-advisories.mjs --fix    relock past every advisory that has a fix
// Exit: 0 no fixable advisory left · 1 a fixable advisory remains · 2 the lock or OSV was unreadable
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCK = join(HERE, 'requirements.txt');
const OVERRIDES = join(HERE, 'overrides.txt');
const OSV = 'https://api.osv.dev/v1';
const norm = (name) => name.toLowerCase().replace(/[._]/g, '-');

export function lockedPackages(text) {
  return [...String(text).matchAll(/^([A-Za-z0-9][\w.-]*)==([^\s\\]+)/gm)].map((m) => ({ name: norm(m[1]), version: m[2] }));
}

const release = (v) => String(v).split(/[^0-9.]/)[0].split('.').filter(Boolean).map(Number);
export function newer(a, b) {
  const [x, y] = [release(a), release(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/** The lowest release past `version` that fixes `vuln` in `name`, or null when none is published. */
export function fixedRelease(vuln, name, version) {
  const fixes = (vuln.affected || [])
    .filter((a) => a.package?.ecosystem === 'PyPI' && norm(a.package.name) === name)
    .flatMap((a) => a.ranges || []).filter((r) => r.type === 'ECOSYSTEM')
    .flatMap((r) => r.events || []).map((e) => e.fixed).filter((f) => f && newer(f, version));
  return fixes.reduce((low, f) => (low === null || newer(low, f) ? f : low), null);
}

/** overrides.txt with a floor per { name: version }; a ceiling the floor passes moves to the next major. */
export function withFloors(text, floors) {
  const left = new Map(Object.entries(floors));
  const line = (name, floor, ceiling) => `${name}>=${floor}${ceiling ? `,<${Math.max(ceiling, release(floor)[0] + 1)}` : ''}`;
  const lines = String(text).trimEnd().split('\n').map((l) => {
    const m = /^([A-Za-z0-9][\w.-]*)>=[0-9a-z.]+(?:,<(\d+))?$/.exec(l.trim());
    const floor = m && left.get(norm(m[1]));
    if (!floor) return l;
    left.delete(norm(m[1]));
    return line(m[1], floor, Number(m[2]) || 0);
  });
  for (const [name, floor] of left) lines.push(line(name, floor, release(floor)[0] + 1));
  return `${lines.join('\n')}\n`;
}

async function osv(path, body) {
  const res = await fetch(`${OSV}${path}`, { signal: AbortSignal.timeout(30_000), ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  if (!res.ok) throw new Error(`OSV answered ${res.status} for ${path}`);
  return res.json();
}

/** [{ name, version, id, fixed }] for the lock as it is on disk. */
async function advisories() {
  const packages = lockedPackages(readFileSync(LOCK, 'utf8'));
  if (!packages.length) throw new Error('container/requirements.txt pins no package');
  const { results } = await osv('/querybatch', { queries: packages.map((p) => ({ version: p.version, package: { name: p.name, ecosystem: 'PyPI' } })) });
  if (results?.length !== packages.length) throw new Error('OSV did not answer for every package');
  const hits = results.flatMap((r, i) => (r.vulns || []).map((v) => ({ ...packages[i], id: v.id })));
  const found = await Promise.all(hits.map(async (h) => {
    const vuln = await osv(`/vulns/${encodeURIComponent(h.id)}`);
    return vuln.withdrawn ? null : { ...h, fixed: fixedRelease(vuln, h.name, h.version) };
  }));
  return found.filter(Boolean);
}

const fixable = (found) => found.filter((f) => f.fixed);
export function floorsFor(found) {
  const floors = {};
  for (const f of fixable(found)) if (!floors[f.name] || newer(f.fixed, floors[f.name])) floors[f.name] = f.fixed;
  return floors;
}

function relock(names) {
  const r = spawnSync('sh', [join(HERE, 'relock.sh'), ...names.flatMap((n) => ['--upgrade-package', n])], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`container/relock.sh exited ${r.status ?? r.signal}`);
}

async function main(argv) {
  if (argv.some((a) => a !== '--fix')) throw new Error(`unknown argument ${argv.find((a) => a !== '--fix')}`);
  let found = await advisories();
  if (argv.includes('--fix') && fixable(found).length) {
    relock(Object.keys(floorsFor(found)));
    found = await advisories();
    const held = floorsFor(found);
    if (Object.keys(held).length) {
      writeFileSync(OVERRIDES, withFloors(readFileSync(OVERRIDES, 'utf8'), held));
      relock(Object.keys(held));
      found = await advisories();
    }
  }
  for (const f of found) console.log(`${f.name} ${f.version}: ${f.id}, ${f.fixed ? `fixed in ${f.fixed}` : 'no fixed release'}`);
  console.log(`lock-advisories: ${found.length} open, ${fixable(found).length} fixable`);
  return fixable(found).length ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(`lock-advisories: ${e.message}`); process.exitCode = 2; });
}
