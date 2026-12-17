#!/usr/bin/env node
// usage: node bin/deps-exist.mjs [rootDir]   (default '.')
// env, read at call time: CW_DEPS_EXIST_ROOT (overrides rootDir), CW_DEPS_EXIST_MIN_AGE_HOURS
//   (the dep-version-very-new window, default 72), CW_DEPS_EXIST_MAX_LOOKUPS (default 3000),
//   CW_DEPS_EXIST_CONCURRENCY (requests in flight per registry, default 6; crates.io takes at most 2),
//   CW_NOW (the clock), and the source variables of bin/lib/registry-exist.mjs: CW_DEPS_EXIST_NPM_URL,
//   CW_DEPS_EXIST_PYPI_URL, CW_DEPS_EXIST_CRATES_URL, CW_DEPS_EXIST_OFFLINE, CW_DEPS_EXIST_TIMEOUT_MS
// exit: 0 ran (no manifest, or nothing that could be looked up, is a void with filesScanned 0)
//   · 2 could not run (the root is unreadable or not a directory)
// output: {tool, summary:{findings, byRule, filesScanned, packagesChecked, minAgeHours, manifests,
//   unmeasured, notApplicable, notApplicableCount, unparseable, unreadable, sources, requests,
//   partial?, partialReasons?, voidReason?, noManifest?}, findings:[{rule, path, ecosystem,
//   package, version, sev, cwe, detail}]}
//
// Does every dependency the tree names exist in the public registry it resolves from? The
// advisory lanes ask whether a locked version has a published CVE, and every one of them answers
// "nothing known" for a name nobody ever published: a package a code generator invented, a typo, a name
// pulled from the registry. Such a name is unclaimed, and whoever registers it next is installed by
// the next npm, pip or Cargo install. This lane asks the registry.
//
// Read: package.json, package-lock.json and npm-shrinkwrap.json (npm); requirements*.txt,
// pyproject.toml, Pipfile.lock and poetry.lock (PyPI); Cargo.toml and Cargo.lock (crates.io). A
// lockfile's entry is checked at its locked version; a manifest's entry at its version when that is
// exact, by name otherwise, and only when no lockfile beside it already names the package.
//
// Rules: dep-not-in-registry (high), dep-version-unpublished (high), dep-version-very-new (low),
// all CWE-1357. Finding identity is (rule, path, ecosystem, package, version): no line numbers.
//
// What is never a finding and never clean: a package resolved from somewhere else (a private
// registry, another index, git, a path, a workspace member) is listed in notApplicable; a lookup
// with no answer (offline, a timeout, a refused connection, a 429, any other status) is listed in
// unmeasured with its reason and makes the read partial. After a 429, or three failed lookups in a
// row, a registry is not asked again this run, and every lookup left is unmeasured saying so.
//
// The lane sends package names and versions to registry.npmjs.org, pypi.org and crates.io (EGRESS
// registry), and nothing else.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { isMainModule } from '../lib/is-main.mjs';
import { parseToml } from '../lib/toml.mjs';
import { nowISO } from '../lib/clock.mjs';
import { DEP_KINDS, nonRegistryReason, mapLimit } from './lib/npm-versions.mjs';
import { lookup, unaskable, normalisePypi, breaker, newTally, baseOf, ECOSYSTEMS } from './lib/registry-exist.mjs';

export const TOOL = 'deps-exist';

// [rule, cwe, sev]
export const RULES = Object.freeze([
  ['dep-not-in-registry', 'CWE-1357', 'high'],
  ['dep-version-unpublished', 'CWE-1357', 'high'],
  ['dep-version-very-new', 'CWE-1357', 'low'],
]);
export const RULE_CWE = Object.freeze(Object.fromEntries(RULES.map(([r, c]) => [r, c])));
export const RULE_SEV = Object.freeze(Object.fromEntries(RULES.map(([r, , s]) => [r, s])));

export const DEFAULT_MIN_AGE_HOURS = 72;
const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', 'coverage', '.next', 'target', '.venv', 'venv', '__pycache__', 'site-packages']);
const MAX_DEPTH = 6;
const LIST_CAP = 200;
const posix = (p) => p.split(sep).join('/');
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const ECO_LABEL = { npm: 'npm', pypi: 'PyPI', crates: 'crates.io' };

export const minAgeHours = () => {
  const n = Number(process.env.CW_DEPS_EXIST_MIN_AGE_HOURS);
  return process.env.CW_DEPS_EXIST_MIN_AGE_HOURS !== undefined && process.env.CW_DEPS_EXIST_MIN_AGE_HOURS !== '' && Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_AGE_HOURS;
};
const maxLookups = () => { const n = Number(process.env.CW_DEPS_EXIST_MAX_LOOKUPS); return Number.isInteger(n) && n > 0 ? n : 3000; };
const concurrency = (eco) => {
  const n = Number(process.env.CW_DEPS_EXIST_CONCURRENCY);
  const c = Number.isInteger(n) && n > 0 ? n : 6;
  // crates.io's data-access policy asks crawlers for about one request a second.
  return eco === 'crates' ? Math.min(c, 2) : c;
};

// ── which files ─────────────────────────────────────────────────────────────────────────────────
const KIND_OF = {
  'package.json': ['npm', 'declared'], 'package-lock.json': ['npm', 'locked'], 'npm-shrinkwrap.json': ['npm', 'locked'],
  'pyproject.toml': ['pypi', 'declared'], 'Pipfile.lock': ['pypi', 'locked'], 'poetry.lock': ['pypi', 'locked'],
  'Cargo.toml': ['crates', 'declared'], 'Cargo.lock': ['crates', 'locked'],
};
const isRequirements = (name) => /^requirements[\w.-]*\.txt$/i.test(name);

/** Every manifest and lockfile the lane reads, bounded in depth so a monorepo terminates. Sorted. */
export function findManifests(root, maxDepth = MAX_DEPTH) {
  const out = []; const unreadable = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch (e) {
      unreadable.push({ path: posix(relative(root, dir)) || '.', code: (e && e.code) || 'EUNKNOWN' });
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!IGNORE.has(e.name) && depth < maxDepth) walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      const k = KIND_OF[e.name] || (isRequirements(e.name) ? ['pypi', 'declared'] : null);
      if (k) out.push({ abs: p, path: posix(relative(root, p)), dir: posix(relative(root, dir)) || '.', name: e.name, ecosystem: k[0], role: k[1] });
    }
  };
  walk(root, 0);
  out.sort((a, b) => cmp(a.path, b.path));
  return { files: out, unreadable };
}

// ── parsers: (text, ctx) -> {entries:[{name, version|null, skip?}], localNames:[], wholeFileSkip?} ──
// `skip` is the reason a package is out of this lane's reach (another registry, git, a path): it
// goes to notApplicable, never to a lookup.
const PUBLIC_NPM_HOSTS = new Set(['registry.npmjs.org', 'registry.yarnpkg.com']);
const HOST_RX = /^[a-z0-9.-]+(?::\d+)?$/i;
const hostOf = (u) => { if (!URL.canParse(u)) return null; const h = new URL(u).host; return HOST_RX.test(h) ? h : 'another host'; };

/** `.npmrc` lines that send packages elsewhere: `registry=` for all, `@scope:registry=` per scope. */
export function npmrcRouting(text) {
  const out = { registry: null, scopes: new Map() };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const m = /^(@[^:\s]+:)?registry\s*=\s*(\S+)/.exec(line);
    if (!m) continue;
    const host = hostOf(m[2].replace(/^["']|["']$/g, ''));
    if (!host || PUBLIC_NPM_HOSTS.has(host)) continue;
    if (m[1]) out.scopes.set(m[1].slice(0, -1).toLowerCase(), host);
    else out.registry = host;
  }
  return out;
}
const routedElsewhere = (routing, name) => {
  if (!routing) return null;
  const scope = name.startsWith('@') ? name.split('/')[0].toLowerCase() : null;
  if (scope && routing.scopes.has(scope)) return `the .npmrc sends ${scope} to ${routing.scopes.get(scope)}`;
  if (routing.registry) return `the .npmrc sends packages to ${routing.registry}`;
  return null;
};

const EXACT_NPM = /^=?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

export function parsePackageJson(text, { routing } = {}) {
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('package.json is not an object');
  const entries = [];
  const localNames = typeof doc.name === 'string' && doc.name ? [doc.name] : [];
  for (const kind of DEP_KINDS) {
    const deps = doc[kind];
    if (deps === undefined) continue;
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) throw new Error(`package.json ${kind} is not an object`);
    for (const [key, specRaw] of Object.entries(deps)) {
      const spec = String(specRaw ?? '').trim();
      let name = key; let range = spec;
      const alias = /^npm:((?:@[^/@\s]+\/)?[^@\s]+)(?:@(.*))?$/.exec(spec);
      if (alias) { name = alias[1]; range = alias[2] ?? ''; }
      const why = alias ? null : nonRegistryReason(spec);
      // A dist-tag still names a registry package: npm resolves it there. Everything else is not one.
      if (why && !/dist-tag/.test(why)) { entries.push({ name, version: null, skip: why }); continue; }
      const elsewhere = routedElsewhere(routing, name);
      if (elsewhere) { entries.push({ name, version: null, skip: elsewhere }); continue; }
      const exact = EXACT_NPM.exec(range.trim());
      entries.push({ name, version: exact ? exact[1] : null });
    }
  }
  return { entries, localNames };
}

export function parseNpmLock(text, { routing } = {}) {
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== 'object') throw new Error('lockfile is not an object');
  const entries = []; const localNames = [];
  const judge = (name, e) => {
    if (e.link) return;
    if (typeof e.version !== 'string' || !e.version) return;
    if (e.inBundle || e.bundled) { entries.push({ name, version: e.version, skip: 'bundled inside its parent\'s tarball, not fetched from the registry' }); return; }
    const resolvedUrl = typeof e.resolved === 'string' ? e.resolved : '';
    if (resolvedUrl) {
      if (!/^https?:/i.test(resolvedUrl)) { entries.push({ name, version: e.version, skip: `resolved from ${resolvedUrl.split(':')[0]}:, not a registry` }); return; }
      const host = hostOf(resolvedUrl);
      if (!PUBLIC_NPM_HOSTS.has(host)) { entries.push({ name, version: e.version, skip: `resolved from ${host}, not the public npm registry` }); return; }
    } else {
      const elsewhere = routedElsewhere(routing, name);
      if (elsewhere) { entries.push({ name, version: e.version, skip: elsewhere }); return; }
    }
    if (!/^\d/.test(e.version)) { entries.push({ name, version: null, skip: `locked at ${e.version.split(':')[0]}…, not a registry version` }); return; }
    entries.push({ name, version: e.version });
  };
  if (doc.packages && typeof doc.packages === 'object') {
    for (const [key, e] of Object.entries(doc.packages)) {
      if (!e || typeof e !== 'object') continue;
      const i = key.lastIndexOf('node_modules/');
      if (i < 0) { if (typeof e.name === 'string' && e.name) localNames.push(e.name); continue; }
      const name = typeof e.name === 'string' && e.name ? e.name : key.slice(i + 'node_modules/'.length);
      if (name) judge(name, e);
    }
  } else if (doc.dependencies && typeof doc.dependencies === 'object') {
    const walk = (deps) => {
      for (const [name, e] of Object.entries(deps || {})) {
        if (!e || typeof e !== 'object') continue;
        judge(name, e);
        if (e.dependencies) walk(e.dependencies);
      }
    };
    walk(doc.dependencies);
  } else throw new Error(`lockfileVersion ${doc.lockfileVersion ?? 'unknown'} carries neither packages nor dependencies`);
  return { entries, localNames };
}

// PEP 508: a name, optional extras, then a specifier, a URL (`@`), or nothing.
const PEP508 = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/;
const PYPI_HOSTS = new Set(['pypi.org', 'pypi.python.org', 'files.pythonhosted.org']);
const isPypiUrl = (u) => { const h = hostOf(u); return !!h && PYPI_HOSTS.has(h.replace(/:\d+$/, '')); };

/** One PEP 508 requirement string -> {name, version|null, skip?}, or null when it names nothing. */
export function pep508(req) {
  const s = String(req ?? '').trim();
  const m = PEP508.exec(s);
  if (!m) return null;
  const rest = m[2].split(';')[0].trim();
  if (rest.startsWith('@')) return { name: m[1], version: null, skip: 'declared by URL, not resolved from the index' };
  const exact = /^===?\s*([^\s,*]+)$/.exec(rest);
  return { name: m[1], version: exact ? exact[1] : null };
}

export function parseRequirements(text) {
  const entries = []; let otherIndex = null; let extraIndex = null;
  const joined = String(text).replace(/\\\r?\n/g, ' ');
  for (const raw of joined.split('\n')) {
    let line = raw.replace(/\r$/, '').replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    const idx = /^(?:-i|--index-url)(?:\s+|=)(\S+)/.exec(line);
    if (idx) { if (!isPypiUrl(idx[1])) otherIndex = hostOf(idx[1]) || 'another index'; continue; }
    const extra = /^--extra-index-url(?:\s+|=)(\S+)/.exec(line);
    if (extra) { if (!isPypiUrl(extra[1])) extraIndex = hostOf(extra[1]) || 'another index'; continue; }
    if (line.startsWith('-')) continue; // -r, -c, -e and other options name no index package here
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line) || line.startsWith('.') || line.startsWith('/')) continue;
    line = line.replace(/\s--hash[=\s]\S+/g, '').trim();
    const r = pep508(line);
    if (r) entries.push(r);
  }
  if (otherIndex) for (const e of entries) if (!e.skip) e.skip = `the file installs from ${otherIndex}, not PyPI`;
  return { entries, localNames: [], extraIndex };
}

export function parsePyproject(text) {
  const doc = parseToml(text);
  const entries = []; const localNames = [];
  const project = doc.project && typeof doc.project === 'object' ? doc.project : {};
  if (typeof project.name === 'string') localNames.push(project.name);
  const uvSources = doc.tool?.uv?.sources && typeof doc.tool.uv.sources === 'object' ? doc.tool.uv.sources : {};
  const uvDefault = (Array.isArray(doc.tool?.uv?.index) ? doc.tool.uv.index : []).find((i) => i && i.default === true && typeof i.url === 'string' && !isPypiUrl(i.url));
  const poetry = doc.tool?.poetry && typeof doc.tool.poetry === 'object' ? doc.tool.poetry : null;
  if (poetry && typeof poetry.name === 'string') localNames.push(poetry.name);
  const poetryPrimary = (Array.isArray(poetry?.source) ? poetry.source : []).find((s) => s && (s.default === true || s.priority === 'default' || s.priority === 'primary') && typeof s.url === 'string' && !isPypiUrl(s.url));
  const sourced = new Set(Object.keys(uvSources).map(normalisePypi));
  const fromStrings = (list) => {
    for (const req of Array.isArray(list) ? list : []) {
      if (typeof req !== 'string') continue;
      const r = pep508(req);
      if (!r) continue;
      if (!r.skip && sourced.has(normalisePypi(r.name))) r.skip = 'tool.uv.sources resolves it from a path, git or another index';
      entries.push(r);
    }
  };
  fromStrings(project.dependencies);
  if (project['optional-dependencies'] && typeof project['optional-dependencies'] === 'object') for (const l of Object.values(project['optional-dependencies'])) fromStrings(l);
  if (doc['dependency-groups'] && typeof doc['dependency-groups'] === 'object') for (const l of Object.values(doc['dependency-groups'])) fromStrings(l);
  if (poetry) {
    const tables = [poetry.dependencies, poetry['dev-dependencies'], ...Object.values(poetry.group && typeof poetry.group === 'object' ? poetry.group : {}).map((g) => g && g.dependencies)];
    for (const t of tables) {
      if (!t || typeof t !== 'object') continue;
      for (const [name, v] of Object.entries(t)) {
        if (name.toLowerCase() === 'python') continue;
        const specs = Array.isArray(v) ? v : [v];
        const tbl = specs.find((x) => x && typeof x === 'object');
        if (tbl && (tbl.path || tbl.git || tbl.url || tbl.file)) { entries.push({ name, version: null, skip: 'declared from a path, git or URL, not the index' }); continue; }
        if (tbl && tbl.source) { entries.push({ name, version: null, skip: 'poetry resolves it from a named source, not PyPI' }); continue; }
        const ver = typeof v === 'string' ? v : tbl && typeof tbl.version === 'string' ? tbl.version : '';
        const exact = /^==\s*([^\s,*]+)$/.exec(ver.trim());
        entries.push({ name, version: exact ? exact[1] : null });
      }
    }
  }
  const other = uvDefault ? hostOf(uvDefault.url) : poetryPrimary ? hostOf(poetryPrimary.url) : null;
  if (other) for (const e of entries) if (!e.skip) e.skip = `the project's default index is ${other}, not PyPI`;
  return { entries, localNames };
}

export function parsePipfileLock(text) {
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== 'object') throw new Error('Pipfile.lock is not an object');
  const sources = Array.isArray(doc._meta?.sources) ? doc._meta.sources : [];
  const byName = new Map(sources.filter((s) => s && typeof s.name === 'string').map((s) => [s.name, s]));
  const entries = [];
  for (const section of ['default', 'develop']) {
    const t = doc[section];
    if (t === undefined) continue;
    if (!t || typeof t !== 'object') throw new Error(`Pipfile.lock ${section} is not an object`);
    for (const [name, e] of Object.entries(t)) {
      if (!e || typeof e !== 'object') continue;
      if (e.git || e.path || e.file || e.editable) { entries.push({ name, version: null, skip: 'locked from git, a path or a file, not the index' }); continue; }
      const src = typeof e.index === 'string' ? byName.get(e.index) : sources[0];
      if (src && typeof src.url === 'string' && !isPypiUrl(src.url)) { entries.push({ name, version: null, skip: `locked from ${hostOf(src.url) || 'another index'}, not PyPI` }); continue; }
      const v = typeof e.version === 'string' ? /^===?\s*(\S+)$/.exec(e.version.trim()) : null;
      entries.push({ name, version: v ? v[1] : null });
    }
  }
  return { entries, localNames: [] };
}

export function parsePoetryLock(text) {
  const doc = parseToml(text);
  const entries = [];
  for (const p of Array.isArray(doc.package) ? doc.package : []) {
    if (!p || typeof p.name !== 'string' || typeof p.version !== 'string') continue;
    const src = p.source && typeof p.source === 'object' ? p.source : null;
    if (src && src.type !== 'legacy') { entries.push({ name: p.name, version: p.version, skip: `locked from a ${String(src.type || 'non-index').replace(/[^\w-]/g, '')} source, not the index` }); continue; }
    if (src && typeof src.url === 'string' && !isPypiUrl(src.url)) { entries.push({ name: p.name, version: p.version, skip: `locked from ${hostOf(src.url) || 'another index'}, not PyPI` }); continue; }
    entries.push({ name: p.name, version: p.version });
  }
  return { entries, localNames: [] };
}

const CARGO_TABLES = ['dependencies', 'dev-dependencies', 'build-dependencies'];
export function parseCargoToml(text) {
  const doc = parseToml(text);
  const entries = []; const localNames = [];
  if (typeof doc.package?.name === 'string') localNames.push(doc.package.name);
  const tables = [...CARGO_TABLES.map((t) => doc[t]), doc.workspace?.dependencies];
  if (doc.target && typeof doc.target === 'object') for (const t of Object.values(doc.target)) if (t && typeof t === 'object') tables.push(...CARGO_TABLES.map((k) => t[k]));
  for (const t of tables) {
    if (!t || typeof t !== 'object') continue;
    for (const [key, v] of Object.entries(t)) {
      if (typeof v === 'string') { const ex = /^=\s*(\S+)$/.exec(v.trim()); entries.push({ name: key, version: ex ? ex[1] : null }); continue; }
      if (!v || typeof v !== 'object') continue;
      const name = typeof v.package === 'string' ? v.package : key;
      if (v.workspace === true) continue; // its table is read where the workspace declares it
      if (v.path || v.git) { entries.push({ name, version: null, skip: 'declared from a path or git, not crates.io' }); continue; }
      if (typeof v.registry === 'string' && v.registry !== 'crates-io') { entries.push({ name, version: null, skip: 'declared from another registry, not crates.io' }); continue; }
      const ex = typeof v.version === 'string' ? /^=\s*(\S+)$/.exec(v.version.trim()) : null;
      entries.push({ name, version: ex ? ex[1] : null });
    }
  }
  return { entries, localNames };
}

const CRATES_SOURCES = [/^registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index$/, /^sparse\+https:\/\/index\.crates\.io\/?$/];
export function parseCargoLock(text) {
  const doc = parseToml(text);
  const entries = []; const localNames = [];
  for (const p of Array.isArray(doc.package) ? doc.package : []) {
    if (!p || typeof p.name !== 'string' || typeof p.version !== 'string') continue;
    if (typeof p.source !== 'string') { localNames.push(p.name); continue; }
    if (!CRATES_SOURCES.some((rx) => rx.test(p.source))) { entries.push({ name: p.name, version: p.version, skip: `locked from a ${p.source.split('+')[0].replace(/[^\w-]/g, '')} source, not crates.io` }); continue; }
    entries.push({ name: p.name, version: p.version });
  }
  return { entries, localNames };
}

function parseFile(f, text, ctx) {
  switch (f.name) {
    case 'package.json': return parsePackageJson(text, ctx);
    case 'package-lock.json': case 'npm-shrinkwrap.json': return parseNpmLock(text, ctx);
    case 'pyproject.toml': return parsePyproject(text);
    case 'Pipfile.lock': return parsePipfileLock(text);
    case 'poetry.lock': return parsePoetryLock(text);
    case 'Cargo.toml': return parseCargoToml(text);
    case 'Cargo.lock': return parseCargoLock(text);
    default: return parseRequirements(text);
  }
}

const keyName = (eco, name) => (eco === 'pypi' ? normalisePypi(name) : eco === 'crates' ? name.toLowerCase().replace(/-/g, '_') : name);

function readRouting(root, dir) {
  // The directory's own .npmrc, else the root's: the two places npm reads inside a project.
  // Only absence passes: an .npmrc that exists and cannot be read may route every package elsewhere,
  // so the throw makes the manifest unparseable (and the read partial) rather than public.
  for (const d of [dir, '.']) {
    try { return npmrcRouting(readFileSync(join(root, d, '.npmrc'), 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw new Error(`${d === '.' ? '' : `${d}/`}.npmrc unreadable (${e.code || e.message})`);
    }
  }
  return null;
}

// ── the scan ────────────────────────────────────────────────────────────────────────────────────

/**
 * Scan a tree. `fetchImpl` is the network, injected by tests; every request goes through
 * bin/lib/registry-exist.mjs. Resolves {report, exit}.
 */
export async function scan(rootDir, { fetchImpl = globalThis.fetch } = {}) {
  const root = resolve(process.env.CW_DEPS_EXIST_ROOT || rootDir || '.');
  const hours = minAgeHours();
  const nowMs = Date.parse(nowISO());
  const run = { tally: newTally(), breaker: breaker() };
  const sources = Object.fromEntries(ECOSYSTEMS.map((e) => [e, baseOf(e).label]));
  const summary = { findings: 0, byRule: {}, filesScanned: 0, packagesChecked: 0, minAgeHours: hours, manifests: [], unmeasured: [], unmeasuredCount: 0, notApplicable: [], notApplicableCount: 0, unparseable: [], unreadable: [], sources, requests: run.tally };
  const report = { tool: TOOL, summary, findings: [] };

  const { files, unreadable } = findManifests(root);
  summary.unreadable.push(...unreadable);
  if (!files.length) {
    summary.noManifest = true;
    summary.voidReason = 'no npm, PyPI or Cargo manifest or lockfile in the tree';
    return { report, exit: 0 };
  }

  // Parse everything first: local package names (workspace members, the project itself) are only
  // known once every manifest is read, and a dependency on one of them is not a registry question.
  const parsed = [];
  const localNames = Object.fromEntries(ECOSYSTEMS.map((e) => [e, new Set()]));
  for (const f of files) {
    let text;
    try { text = readFileSync(f.abs, 'utf8'); } catch (e) { summary.unreadable.push({ path: f.path, code: (e && e.code) || 'EUNKNOWN' }); continue; }
    let p;
    try { p = parseFile(f, text, { routing: f.ecosystem === 'npm' ? readRouting(root, f.dir) : null }); } catch (e) {
      summary.unparseable.push({ path: f.path, why: String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 160) });
      continue;
    }
    for (const n of p.localNames) localNames[f.ecosystem].add(keyName(f.ecosystem, n));
    parsed.push({ f, p });
  }
  const lockedInDir = new Map();
  for (const { f, p } of parsed) {
    if (f.role !== 'locked') continue;
    const k = `${f.ecosystem}\u0000${f.dir}`;
    if (!lockedInDir.has(k)) lockedInDir.set(k, new Set());
    for (const e of p.entries) lockedInDir.get(k).add(keyName(f.ecosystem, e.name));
  }

  // The rows to judge, and the distinct lookups they need.
  const rows = [];
  const notApplicable = [];
  const wanted = new Map(); // eco\0key -> {eco, name, versions:Set}
  for (const { f, p } of parsed) {
    const covered = f.role === 'declared' ? lockedInDir.get(`${f.ecosystem}\u0000${f.dir}`) : null;
    const seen = new Set();
    let rowsHere = 0;
    for (const e of p.entries) {
      const k = keyName(f.ecosystem, e.name);
      const id = `${k}\u0000${e.version ?? ''}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (covered && covered.has(k)) continue; // the lockfile beside it names the package, at a version
      if (e.skip) { notApplicable.push({ path: f.path, ecosystem: f.ecosystem, package: e.name, ...(e.version ? { version: e.version } : {}), why: e.skip }); continue; }
      if (localNames[f.ecosystem].has(k)) { notApplicable.push({ path: f.path, ecosystem: f.ecosystem, package: e.name, why: 'a package in this tree (a workspace member or the project itself)' }); continue; }
      rows.push({ path: f.path, ecosystem: f.ecosystem, name: e.name, version: e.version ?? null, extraIndex: p.extraIndex || null });
      rowsHere++;
      const bad = unaskable(f.ecosystem, e.name, e.version ?? null);
      if (bad) { rows[rows.length - 1].unaskable = bad; continue; }
      const wk = `${f.ecosystem}\u0000${k}`;
      if (!wanted.has(wk)) wanted.set(wk, { eco: f.ecosystem, key: k, name: e.name, versions: new Set() });
      if (e.version) wanted.get(wk).versions.add(e.version);
    }
    summary.manifests.push({ path: f.path, ecosystem: f.ecosystem, role: f.role, packages: rowsHere });
  }

  // Look up, one pool per registry, capped in total.
  const jobs = [...wanted.values()].sort((a, b) => cmp(a.eco, b.eco) || cmp(a.key, b.key));
  const cap = maxLookups();
  const over = new Set(jobs.slice(cap).map((j) => `${j.eco}\u0000${j.key}`));
  const answers = new Map();
  const windowMs = hours * 3600_000;
  await Promise.all(ECOSYSTEMS.map(async (eco) => {
    const mine = jobs.slice(0, cap).filter((j) => j.eco === eco);
    const res = await mapLimit(mine, concurrency(eco), (j) => lookup(eco, j.name, [...j.versions].sort(), { fetchImpl, run, windowMs, nowMs }));
    mine.forEach((j, i) => answers.set(`${eco}\u0000${j.key}`, res[i]));
  }));

  // Judge.
  const findings = []; const unmeasured = []; const scannedFiles = new Set(); const checked = new Set();
  const add = (rule, row, detail) => findings.push({ rule, path: row.path, ecosystem: row.ecosystem, package: row.name, version: row.version ?? '', sev: RULE_SEV[rule], cwe: RULE_CWE[rule], detail });
  const miss = (row, kind, why) => unmeasured.push({ path: row.path, ecosystem: row.ecosystem, package: row.name, ...(row.version ? { version: row.version } : {}), kind, why });
  for (const row of rows) {
    const label = ECO_LABEL[row.ecosystem];
    const spec = row.version ? `${row.name}@${row.version}` : row.name;
    if (row.unaskable) { miss(row, 'unaskable', row.unaskable); continue; }
    const wk = `${row.ecosystem}\u0000${keyName(row.ecosystem, row.name)}`;
    if (over.has(wk)) { miss(row, 'over-cap', `more than ${cap} distinct packages (CW_DEPS_EXIST_MAX_LOOKUPS): not looked up`); continue; }
    const a = answers.get(wk);
    if (!a || a.status === 'error') { miss(row, a?.kind || 'error', a?.reason || 'no answer'); continue; }
    if (a.status === 'not-found') {
      // A name another index may hold is not shown to be absent everywhere it installs from.
      if (row.extraIndex) { notApplicable.push({ path: row.path, ecosystem: row.ecosystem, package: row.name, why: `not on PyPI, and the file also installs from ${row.extraIndex}, which this lane does not query` }); continue; }
      scannedFiles.add(row.path); checked.add(`${wk}\u0000${row.version ?? ''}`);
      add('dep-not-in-registry', row, `${row.name} does not exist on ${label}: the registry answered 404 for the name. Whoever registers it next is what this ${row.path.split('/').pop()} installs`);
      continue;
    }
    if (!row.version) {
      scannedFiles.add(row.path); checked.add(`${wk}\u0000`);
      if (a.unpublishedAll || a.noVersions) add('dep-version-unpublished', row, `${row.name} exists on ${label} with no published version: every version was unpublished`);
      continue;
    }
    const v = a.versions.get(row.version);
    if (!v || v.state === 'error') { miss(row, v?.kind || 'error', v?.reason || 'no answer for this version'); continue; }
    scannedFiles.add(row.path);
    checked.add(`${wk}\u0000${row.version}`);
    if (v.state === 'unpublished' || v.state === 'never') {
      const how = v.why ? `: ${v.why}` : v.state === 'unpublished' ? ': it was published and later removed' : ': no such version was ever published';
      add('dep-version-unpublished', row, `${spec} is not installable from ${label}${how}`);
      continue;
    }
    if (v.publishedAt) {
      const ageH = (nowMs - Date.parse(v.publishedAt)) / 3600_000;
      if (ageH < hours) {
        add('dep-version-very-new', row, ageH < 0
          ? `${spec} carries a publish time after this run's clock (${v.publishedAt}): treated as inside the ${hours}-hour window`
          : `${spec} was published ${v.publishedAt}, ${Math.floor(ageH)} hour(s) before this run: inside the ${hours}-hour window in which a compromised release is still live and not yet pulled`);
      }
    } else if (!v.olderThan) {
      miss(row, 'age-unknown', `${v.ageUnknown || 'no publish time'}: whether it is inside the ${hours}-hour window was not measured`);
    }
  }

  findings.sort((a, b) => cmp(a.path, b.path) || cmp(a.ecosystem, b.ecosystem) || cmp(a.package, b.package) || cmp(a.version, b.version) || cmp(a.rule, b.rule));
  for (const f of findings) summary.byRule[f.rule] = (summary.byRule[f.rule] || 0) + 1;
  summary.byRule = Object.fromEntries(Object.entries(summary.byRule).sort(([a], [b]) => cmp(a, b)));
  summary.findings = findings.length;
  summary.filesScanned = scannedFiles.size;
  summary.packagesChecked = checked.size;
  const byPlace = (a, b) => cmp(a.path, b.path) || cmp(a.package || '', b.package || '') || cmp(a.version || '', b.version || '');
  unmeasured.sort(byPlace);
  notApplicable.sort(byPlace);
  summary.unmeasuredCount = unmeasured.length;
  summary.unmeasured = unmeasured.slice(0, LIST_CAP);
  summary.notApplicableCount = notApplicable.length;
  summary.notApplicable = notApplicable.slice(0, LIST_CAP);
  for (const k of ['unparseable', 'unreadable']) summary[k].sort((a, b) => cmp(a.path, b.path));

  const why = new Map();
  for (const u of unmeasured) { const r = u.kind === 'age-unknown' ? 'publish time not given' : u.why; why.set(r, (why.get(r) || 0) + 1); }
  const partialReasons = [
    ...[...why.entries()].sort(([a], [b]) => cmp(a, b)).map(([r, n]) => `${n} package(s) unmeasured: ${r}`),
    ...summary.unparseable.map((u) => `${u.path}: unparseable`),
    ...summary.unreadable.map((u) => `${u.path}: unreadable (${u.code})`),
  ];
  if (partialReasons.length) { summary.partial = true; summary.partialReasons = partialReasons; }
  if (!summary.filesScanned) {
    summary.voidReason = rows.length ? `no package could be looked up: ${partialReasons.slice(0, 3).join('; ')}`
      : notApplicable.length ? 'every package resolves from somewhere this lane does not query (another registry, git, a path, a workspace member)'
        : summary.unparseable.length || summary.unreadable.length ? 'no manifest could be read'
          : 'no manifest names a dependency';
  }
  report.findings = findings;
  return { report, exit: 0 };
}

// process.exitCode and a return, never process.exit(): on Node 24 and 26 exit() can hang joining a
// worker thread (docs/TRAPS.md), and every error is caught here so none takes the uncaught path.
async function main() {
  const root = resolve(process.env.CW_DEPS_EXIST_ROOT || process.argv[2] || '.');
  let st;
  try { st = lstatSync(root); } catch (e) { process.stderr.write(`deps-exist: cannot read ${root}: ${e.code || e.message}\n`); process.exitCode = 2; return; }
  if (!st.isDirectory()) { process.stderr.write(`deps-exist: ${root} is not a directory\n`); process.exitCode = 2; return; }
  try {
    const { report, exit } = await scan(root);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = exit;
  } catch (e) { process.stderr.write(`deps-exist: could not run: ${e.message}\n`); process.exitCode = 2; }
}

if (isMainModule(import.meta.url)) main();
