// bin/lib/registry-exist.mjs — does a package, and a version of it, exist in its public registry?
// The deps-exist lane's one door to npm, PyPI and crates.io. Every answer is one of three states,
// and the third is never read as either of the first two:
//
//   ok         the registry answered for the name; `versions` says, per asked version, whether it
//              is published (with its publish time when the registry gives one) or not
//   not-found  the registry answered 404 for the NAME
//   error      no answer: offline, a timeout, a refused connection, a rate limit (429), any other
//              status, a body that is not the shape asked for, or a response over the size cap
//
// A 404 for one VERSION is not a 404 for the package: npm is asked for the package document, and
// PyPI and crates.io, which are asked per version, are asked for the package document on a version
// 404 so the two are told apart.
//
// env, read at call time:
//   CW_DEPS_EXIST_NPM_URL     npm registry base (default https://registry.npmjs.org)
//   CW_DEPS_EXIST_PYPI_URL    PyPI base (default https://pypi.org)
//   CW_DEPS_EXIST_CRATES_URL  crates.io base (default https://crates.io)
//     Each takes an http(s) base or a file:// directory holding one file per request path
//     (`<dir>/lodash`, `<dir>/@scope/name`, `<dir>/pypi/<name>/<version>/json`,
//     `<dir>/api/v1/crates/<name>/<version>`); a missing file answers 404. That is how the tests and
//     a canary run with no network.
//   CW_DEPS_EXIST_OFFLINE     `1`: never open a connection; every lookup is an error saying so
//   CW_DEPS_EXIST_TIMEOUT_MS  per request (default 20000)
//
// No retries and no backoff, for fetch-checked's reason: a 429 is an answer about the registry, and
// the caller stops asking that registry for the rest of the run (see `breaker`). The name and the
// version are the only things sent; both are checked against the registry's own name grammar first,
// so a manifest cannot steer a request to another path on the host or out of a file:// base.
import { readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normaliseMeta } from './npm-versions.mjs';
import { rethrowIfBugParsing } from '../rethrow.mjs';

export const ECOSYSTEMS = Object.freeze(['npm', 'pypi', 'crates']);
const UA = 'commitwork (deps-exist lane)';
const MAX_BODY = 64 * 1024 * 1024;
const BREAKER_AFTER = 3;

export const SOURCES = Object.freeze({
  npm: { env: 'CW_DEPS_EXIST_NPM_URL', base: 'https://registry.npmjs.org', label: 'npm registry' },
  pypi: { env: 'CW_DEPS_EXIST_PYPI_URL', base: 'https://pypi.org', label: 'PyPI' },
  crates: { env: 'CW_DEPS_EXIST_CRATES_URL', base: 'https://crates.io', label: 'crates.io' },
});

export const offline = () => process.env.CW_DEPS_EXIST_OFFLINE === '1';
export const timeoutMs = () => { const n = Number(process.env.CW_DEPS_EXIST_TIMEOUT_MS); return Number.isFinite(n) && n > 0 ? n : 20000; };

// The registries' own name grammars, narrowed to what a URL path segment can carry safely.
const NAME_RX = {
  npm: /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9_.~-][a-z0-9._~-]*$/i,
  pypi: /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/,
  crates: /^[A-Za-z][A-Za-z0-9_-]*$/,
};
const VERSION_RX = /^[0-9A-Za-z][0-9A-Za-z.+!_-]*$/;

/** Can this name (and version) be put to the registry at all? A reason when not. */
export function unaskable(eco, name, version = null) {
  const n = String(name ?? '');
  if (!NAME_RX[eco] || n.length > 214 || !NAME_RX[eco].test(n) || /^\.+$/.test(n.split('/').pop())) return `the name is not one the ${SOURCES[eco]?.label || eco} grammar allows, so it was not looked up`;
  if (version !== null && (String(version).length > 128 || !VERSION_RX.test(String(version)))) return 'the version is not a shape a registry keys on, so it was not looked up';
  return null;
}

/** PEP 503: case-insensitive, and runs of -, _ and . are one separator. */
export const normalisePypi = (name) => String(name).toLowerCase().replace(/[-_.]+/g, '-');

// PEP 440, enough to say whether two spellings are one release: `1.0` and `1.0.0`, `1.0a1` and
// `1.0.0-alpha.1`, `1.0.post1` and `1.0-1`. A version outside the grammar compares as its own text.
const PEP440 = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;
export function canonPep440(v) {
  const s = String(v ?? '').trim().toLowerCase();
  const m = PEP440.exec(s);
  if (!m) return s;
  const rel = m[2].split('.').map(Number);
  while (rel.length > 1 && rel[rel.length - 1] === 0) rel.pop();
  let out = `${m[1] && Number(m[1]) ? `${Number(m[1])}!` : ''}${rel.join('.')}`;
  if (m[3]) out += `${{ alpha: 'a', beta: 'b', c: 'rc', pre: 'rc', preview: 'rc' }[m[3]] || m[3]}${Number(m[4] || 0)}`;
  if (m[5] !== undefined || m[6]) out += `.post${Number(m[5] ?? m[7] ?? 0)}`;
  if (m[8]) out += `.dev${Number(m[9] || 0)}`;
  if (m[10]) out += `+${m[10].replace(/[-_]/g, '.')}`;
  return out;
}

/** {url, label, scheme} for an ecosystem's base, read now. The label never carries a local path. */
export function baseOf(eco) {
  const s = SOURCES[eco];
  const raw = (process.env[s.env] || s.base).replace(/\/+$/, '');
  const scheme = URL.canParse(raw) ? new URL(raw).protocol.replace(/:$/, '') : '';
  const label = scheme === 'file' ? `file (${s.env})` : process.env[s.env] ? `${raw} (${s.env})` : raw;
  return { url: raw, label, scheme };
}

/**
 * The per-run breaker: after a 429, or BREAKER_AFTER failures in a row with no answer between them,
 * a registry is not asked again this run. Each lookup it refuses is an error naming the trip.
 */
export function breaker() {
  const state = Object.fromEntries(ECOSYSTEMS.map((e) => [e, { tripped: null, streak: 0 }]));
  return {
    tripped: (eco) => state[eco].tripped,
    answered: (eco) => { state[eco].streak = 0; },
    failed: (eco, err) => {
      const s = state[eco];
      if (s.tripped) return;
      if (err.kind === 'rate-limited') { s.tripped = err.reason; return; }
      if (['timeout', 'network', 'http'].includes(err.kind) && ++s.streak >= BREAKER_AFTER) s.tripped = `${BREAKER_AFTER} lookups in a row failed, the last: ${err.reason}`;
    },
  };
}

const netReason = (e, ms) => {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { kind: 'timeout', reason: `timed out after ${ms} ms` };
  const code = e && e.cause && (e.cause.code || e.cause.name);
  return { kind: 'network', reason: `network error${code ? ` (${code})` : ''}: ${String((e && e.message) || e).slice(0, 120)}` };
};

function viaFile(baseUrl, path) {
  let root;
  try { root = resolve(fileURLToPath(baseUrl)); } catch (e) { return { error: { kind: 'config', reason: `file base unusable: ${e.message}` } }; }
  const target = resolve(join(root, decodeURIComponent(path.split('?')[0])));
  if (target !== root && !target.startsWith(root + sep)) return { error: { kind: 'config', reason: 'request path leaves the file base' } };
  let raw;
  try { raw = readFileSync(target, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EISDIR') return { status: 404 };
    return { error: { kind: 'config', reason: `file base read failed (${e.code || e.message})` } };
  }
  try { return { status: 200, body: JSON.parse(raw) }; } catch (e) { rethrowIfBugParsing(e); return { status: 200, body: undefined }; }
}

/**
 * One request: {status, body} where status is 200 or 404, or {error:{kind, reason}}. Any other
 * status is an error: 429 is `rate-limited`, the rest `http`. `head` asks with HEAD and reads no body.
 */
export async function ask(eco, path, { fetchImpl = globalThis.fetch, accept = 'application/json', head = false, run } = {}) {
  const base = baseOf(eco);
  const label = SOURCES[eco].label;
  const tally = run?.tally;
  const br = run?.breaker;
  if (br?.tripped(eco)) { if (tally) tally.notAsked++; return { error: { kind: 'not-asked', reason: `${label} not asked: ${br.tripped(eco)}` } }; }
  if (base.scheme === 'file') {
    const r = viaFile(base.url, path);
    if (tally) tally[r.error ? 'failed' : 'file']++;
    return r.error ? { error: { kind: r.error.kind, reason: `${base.label}: ${r.error.reason}` } } : r;
  }
  if (base.scheme !== 'http' && base.scheme !== 'https') { if (tally) tally.failed++; return { error: { kind: 'config', reason: `${SOURCES[eco].env} is not an http(s) or file URL` } }; }
  if (offline()) { if (tally) tally.notAsked++; return { error: { kind: 'offline', reason: 'offline (CW_DEPS_EXIST_OFFLINE=1): no registry was asked' } }; }
  const ms = timeoutMs();
  const fail = (err) => { if (tally) tally.failed++; br?.failed(eco, err); return { error: { kind: err.kind, reason: `${label}: ${err.reason}` } }; };
  let res;
  try {
    res = await fetchImpl(`${base.url}${path}`, { method: head ? 'HEAD' : 'GET', headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  } catch (e) { return fail(netReason(e, ms)); }
  if (res.status === 429) return fail({ kind: 'rate-limited', reason: 'rate-limited (HTTP 429)' });
  if (res.status !== 200 && res.status !== 404) return fail({ kind: 'http', reason: `HTTP ${res.status}` });
  if (res.status === 404 || head) { if (tally) tally.network++; br?.answered(eco); return { status: res.status }; }
  let text;
  try {
    const len = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(len) && len > MAX_BODY) return fail({ kind: 'too-large', reason: `response of ${len} bytes is over the ${MAX_BODY}-byte cap` });
    text = await res.text();
  } catch (e) { return fail(netReason(e, ms)); }
  if (text.length > MAX_BODY) return fail({ kind: 'too-large', reason: 'response over the size cap' });
  let body;
  try { body = JSON.parse(text); } catch (e) { rethrowIfBugParsing(e); return fail({ kind: 'shape', reason: 'HTTP 200 with a body that is not JSON' }); }
  if (tally) tally.network++;
  br?.answered(eco);
  return { status: 200, body };
}

export const newTally = () => ({ network: 0, file: 0, failed: 0, notAsked: 0 });

const iso = (s) => { const t = Date.parse(s); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const err = (e) => ({ status: 'error', kind: e.kind, reason: e.reason });
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const shapeErr = (eco, what) => ({ status: 'error', kind: 'shape', reason: `${SOURCES[eco].label}: ${what}` });

// ── npm ─────────────────────────────────────────────────────────────────────────────────────────
// The abbreviated document (versions and `modified`, no per-version times) answers existence. The
// full document, which can run to tens of megabytes, is fetched only when a wanted version exists
// and the package was modified inside the age window, the one case its publish time can matter.
const npmPath = (name) => `/${name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)}`;

async function npmLookup(name, versions, opts, windowMs, nowMs) {
  const abbrev = await ask('npm', npmPath(name), { ...opts, accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' });
  if (abbrev.error) return err(abbrev.error);
  if (abbrev.status === 404) return { status: 'not-found' };
  const raw = abbrev.body;
  if (!isObj(raw) || (raw.versions !== undefined && !isObj(raw.versions))) return shapeErr('npm', 'the package document has no versions map');
  const unpublishedAll = isObj(raw.time) && raw.time.unpublished !== undefined;
  const meta = normaliseMeta({ versions: Object.keys(raw.versions || {}), time: raw.time, 'dist-tags': raw['dist-tags'] });
  const out = { status: 'ok', noVersions: meta.versions.length === 0, versions: new Map() };
  if (unpublishedAll) out.unpublishedAll = true;
  let times = meta.time;
  const present = versions.filter((v) => meta.versions.includes(v));
  const modified = Date.parse(raw.modified ?? raw.time?.modified);
  const needTimes = present.some((v) => !iso(times[v])) && !(Number.isFinite(modified) && nowMs - modified >= windowMs);
  let timeErr = null;
  if (needTimes) {
    const full = await ask('npm', npmPath(name), { ...opts, accept: 'application/json' });
    if (full.error) timeErr = full.error.reason;
    else if (full.status !== 200 || !isObj(full.body) || !isObj(full.body.time)) timeErr = 'the full package document carries no time map';
    else times = full.body.time;
  }
  for (const v of versions) {
    if (meta.versions.includes(v)) {
      const at = iso(times[v]);
      // Last modified before the window opened: no version of it can be younger than the window.
      if (at) out.versions.set(v, { state: 'published', publishedAt: at });
      else if (!needTimes) out.versions.set(v, { state: 'published', publishedAt: null, olderThan: new Date(modified).toISOString() });
      else out.versions.set(v, { state: 'published', publishedAt: null, ageUnknown: timeErr || 'the registry gives no publish time for this version' });
    } else {
      out.versions.set(v, { state: unpublishedAll || meta.time[v] ? 'unpublished' : 'never' });
    }
  }
  return out;
}

// ── PyPI ────────────────────────────────────────────────────────────────────────────────────────
const pypiFiles = (files) => (Array.isArray(files) ? files : []);
const earliest = (files) => files.map((f) => iso(f && (f.upload_time_iso_8601 || f.upload_time))).filter(Boolean).sort()[0] ?? null;

async function pypiLookup(name, versions, opts) {
  const n = encodeURIComponent(normalisePypi(name));
  if (!versions.length) {
    let r = await ask('pypi', `/pypi/${n}/json`, { ...opts, head: true });
    if (r.error && r.error.kind === 'http' && /HTTP 405/.test(r.error.reason)) r = await ask('pypi', `/pypi/${n}/json`, opts);
    if (r.error) return err(r.error);
    return r.status === 404 ? { status: 'not-found' } : { status: 'ok', versions: new Map() };
  }
  const out = { status: 'ok', versions: new Map() };
  let project;
  const projectDoc = async () => (project ??= await ask('pypi', `/pypi/${n}/json`, opts));
  for (const v of versions) {
    const r = await ask('pypi', `/pypi/${n}/${encodeURIComponent(v)}/json`, opts);
    if (r.error) { out.versions.set(v, { state: 'error', kind: r.error.kind, reason: r.error.reason }); continue; }
    if (r.status === 200) {
      if (!isObj(r.body)) { out.versions.set(v, { state: 'error', kind: 'shape', reason: 'PyPI: the release document is not an object' }); continue; }
      const files = pypiFiles(r.body.urls);
      out.versions.set(v, files.length ? { state: 'published', publishedAt: earliest(files), ...(earliest(files) ? {} : { ageUnknown: 'PyPI gives no upload time for this release' }) }
        : { state: 'unpublished', why: 'every file of the release was deleted' });
      continue;
    }
    // A version 404: the release, or the whole project, is not there. The project document says which.
    const p = await projectDoc();
    if (p.error) { out.versions.set(v, { state: 'error', kind: p.error.kind, reason: p.error.reason }); continue; }
    if (p.status === 404) return { status: 'not-found' };
    if (!isObj(p.body) || !isObj(p.body.releases)) { out.versions.set(v, { state: 'error', kind: 'shape', reason: 'PyPI: the project document has no releases map' }); continue; }
    const want = canonPep440(v);
    const key = Object.keys(p.body.releases).find((k) => canonPep440(k) === want);
    if (key === undefined) { out.versions.set(v, { state: 'never' }); continue; }
    const files = pypiFiles(p.body.releases[key]);
    out.versions.set(v, files.length ? { state: 'published', publishedAt: earliest(files), spelled: key, ...(earliest(files) ? {} : { ageUnknown: 'PyPI gives no upload time for this release' }) }
      : { state: 'unpublished', why: 'every file of the release was deleted' });
  }
  return nameAnswered(out);
}

// A lookup in which no request answered has not shown that the NAME exists either: it is an error.
function nameAnswered(out) {
  const all = [...out.versions.values()];
  if (!all.length || all.some((x) => x.state !== 'error')) return out;
  return { status: 'error', kind: all[0].kind, reason: all[0].reason };
}

// ── crates.io ───────────────────────────────────────────────────────────────────────────────────
async function cratesLookup(name, versions, opts) {
  const n = encodeURIComponent(name);
  if (!versions.length) {
    const r = await ask('crates', `/api/v1/crates/${n}`, opts);
    if (r.error) return err(r.error);
    if (r.status === 404) return { status: 'not-found' };
    return isObj(r.body) && isObj(r.body.crate) ? { status: 'ok', versions: new Map() } : shapeErr('crates', 'the crate document has no crate object');
  }
  const out = { status: 'ok', versions: new Map() };
  let crate;
  const crateDoc = async () => (crate ??= await ask('crates', `/api/v1/crates/${n}`, opts));
  for (const v of versions) {
    const r = await ask('crates', `/api/v1/crates/${n}/${encodeURIComponent(v)}`, opts);
    if (r.error) { out.versions.set(v, { state: 'error', kind: r.error.kind, reason: r.error.reason }); continue; }
    if (r.status === 200) {
      const ver = isObj(r.body) && isObj(r.body.version) ? r.body.version : null;
      if (!ver) { out.versions.set(v, { state: 'error', kind: 'shape', reason: 'crates.io: the version document has no version object' }); continue; }
      const at = iso(ver.created_at);
      out.versions.set(v, { state: 'published', publishedAt: at, ...(ver.yanked ? { yanked: true } : {}), ...(at ? {} : { ageUnknown: 'crates.io gives no publish time for this version' }) });
      continue;
    }
    const c = await crateDoc();
    if (c.error) { out.versions.set(v, { state: 'error', kind: c.error.kind, reason: c.error.reason }); continue; }
    if (c.status === 404) return { status: 'not-found' };
    if (!isObj(c.body) || !isObj(c.body.crate)) { out.versions.set(v, { state: 'error', kind: 'shape', reason: 'crates.io: the crate document has no crate object' }); continue; }
    out.versions.set(v, { state: 'never' });
  }
  return nameAnswered(out);
}

/**
 * One package's answer: {status:'ok', versions: Map<version, {state:'published'|'unpublished'|
 * 'never'|'error', publishedAt?, ageUnknown?, reason?}>} | {status:'not-found'} |
 * {status:'error', kind, reason}. `run` carries the tally and the breaker; `fetchImpl` is injected
 * by tests. `windowMs` and `nowMs` let npm skip its large document when no time can matter.
 */
export async function lookup(eco, name, versions = [], { fetchImpl = globalThis.fetch, run, windowMs = 0, nowMs = Date.now() } = {}) {
  const opts = { fetchImpl, run };
  if (eco === 'npm') return npmLookup(name, versions, opts, windowMs, nowMs);
  if (eco === 'pypi') return pypiLookup(name, versions, opts);
  if (eco === 'crates') return cratesLookup(name, versions, opts);
  return { status: 'error', kind: 'config', reason: `no registry for ecosystem ${eco}` };
}
