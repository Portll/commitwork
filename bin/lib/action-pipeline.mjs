// The GitHub Action's analysis pipeline: what happens to the SARIF the baseline produced before
// it is uploaded and fail-on is decided.
//
//   1 parse        every source file the site needs, lexed by bin/lib/source-nodes.mjs
//   2 languages    which language each file is, and how far it could be read
//   3 site         files, nodes (functions, methods, classes), routes and request-input lines
//   4 weaknesses   each result attached to the innermost node that holds its line
//   5 chains       weak nodes joined by resolved calls into findings, with entry reachability
//   6 map          each result's commitwork class (CW, manifests/semgrep-classes) and CWE ids
//   7 remediation  the rule from manifests/remediation-rules.json, with what it closes and raises
//   8 dismissals   recorded judgements from the dismissals file, read from the base commit
//   9 exclusions   commitwork-exclude-* markers in code comments
//
// SMARTER, NOT LESSER. Nothing here drops a lane or a result. The pipeline saves CPU three ways:
// parses are cached by file content (an unchanged file is never lexed twice), stages 4 to 9 run only
// when the baseline produced results, and when it produced none the parse covers only the files the
// pull request changed (to audit any exclusion markers it adds). The parse cache is keyed on the
// file's bytes and PARSER_VERSION, so a cached entry is the same answer a fresh parse would give.
//
// env, read at call time: CW_NOW (pins every timestamp the pipeline writes), CW_SEMGREP_CLASSES_DIR
//   (the class manifests, default manifests/semgrep-classes), CW_RULE_CWE (the per-engine rule to
//   CWE tables, default monitor/ruleId-cwe.json), CW_REMEDIATION_RULES (the remediation rule
//   table, default manifests/remediation-rules.json, refused unless it fits its schema).
//
// WHAT IT REFUSES TO DO.
//   It never mints a severity: a finding's level is the highest of its results' own levels.
//   It never infers a CWE from a rule's name: a CWE comes from the rule, the class manifest or
//   monitor/ruleId-cwe.json, or the result stays unmapped and is counted (monitor/sarif-read.mjs
//   explains why a guessed CWE is worse than a blank).
//   A pull request cannot dismiss or exclude its own findings: dismissals are read from the base
//   commit, and an exclusion marker the pull request adds is recorded as underReview, which still
//   counts toward fail-on, until it merges.
//   When a stage cannot run, the SARIF is left as the baseline wrote it (stricter, not looser) and
//   the reason is reported.

import { createHash } from 'node:crypto';
import { closeSync, constants as fsc, existsSync, fstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomic } from '../../monitor/lockfile.mjs';
import { cweOf, localRuleId, ruleIndex, effectiveLevel, readSarif } from '../../monitor/sarif-read.mjs';
import { nowISO } from '../../lib/clock.mjs';
import { validateAgainstSchema } from '../../lib/json-schema.mjs';
import { scannedGit } from './git-env.mjs';
import { FINGERPRINT_KEY } from './sarif-export.mjs';
import { PARSER_VERSION, MAX_FILE_BYTES, maybeSource, parseSource } from './source-nodes.mjs';
import { repoDirExcluder } from '../scan-exclusions.mjs';

export const PIPELINE_VERSION = 1;
export const DISMISSALS_DEFAULT = '.commitwork/dismissals.json';
export const STAGES = ['parse', 'languages', 'site', 'weaknesses', 'chains', 'map', 'remediation', 'dismissals', 'exclusions'];
const MAX_RESOLVE = 8;      // a call name defined in more places than this is too common to join on
const MAX_REACH = 6;        // call depth searched from an entry point
const MAX_SITE_FILES = 20000;
const LEVEL_RANK = { none: 0, note: 1, warning: 2, error: 3 };

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const posix = (p) => String(p || '').split('\\').join('/').replace(/^\.\//, '');

// ── tables ──────────────────────────────────────────────────────────────────

/** commitwork's own weakness classes (CW) from manifests/semgrep-classes: rule id -> class and CWEs, class -> CWEs. */
export function loadClassTable(dir = process.env.CW_SEMGREP_CLASSES_DIR || join(ROOT, 'manifests/semgrep-classes')) {
  const byRule = new Map();
  const classes = new Map();
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.yaml')).sort()) {
    const cls = f.slice(0, -5);
    const text = readFileSync(join(dir, f), 'utf8');
    const title = (/^#\s*Class rules?:\s*(.+)$/m.exec(text) || [])[1] || cls;
    const entry = { id: cls, title: title.trim(), cwe: new Set(), rules: 0 };
    for (const block of text.split(/^\s*-\s+id:\s*/m).slice(1)) {
      const id = (/^([\w.-]+)/.exec(block) || [])[1];
      if (!id) continue;
      const cweLine = (/^\s*cwe:\s*(.+)$/m.exec(block) || [])[1] || '';
      const cwe = [...new Set([...cweLine.matchAll(/CWE[-_ ]0*(\d+)/gi)].map((m) => `CWE-${Number(m[1])}`))];
      const declared = (/^\s*class:\s*([\w-]+)\s*$/m.exec(block) || [])[1] || cls;
      byRule.set(id, { cls: declared, cwe });
      for (const c of cwe) entry.cwe.add(c);
      entry.rules++;
    }
    classes.set(cls, entry);
  }
  // A rule may declare a class that has no manifest of its own (`class: weak-hash` inside another file).
  for (const { cls } of byRule.values()) if (!classes.has(cls)) classes.set(cls, { id: cls, title: cls, cwe: new Set(), rules: 0 });
  for (const { cls, cwe } of byRule.values()) { const e = classes.get(cls); for (const c of cwe) e.cwe.add(c); }
  // CWE -> the class whose rules declare it most, alphabetical on a tie, so the answer never depends on readdir order.
  const cweToClass = new Map();
  const counts = new Map();
  for (const { cls, cwe } of byRule.values()) for (const c of cwe) {
    const k = `${c}|${cls}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  for (const [k, n] of [...counts].sort(([a], [b]) => cmp(a, b))) {
    const [c, cls] = k.split('|');
    const had = cweToClass.get(c);
    if (!had || n > had.n) cweToClass.set(c, { cls, n });
  }
  return { byRule, classes, cweToClass };
}

/** monitor/ruleId-cwe.json flattened over its engines: rule id -> CWEs. */
export function loadRuleCwe(path = process.env.CW_RULE_CWE || join(ROOT, 'monitor/ruleId-cwe.json')) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const out = new Map();
  for (const [engine, table] of Object.entries(doc)) {
    if (engine.startsWith('$') || !table || typeof table !== 'object') continue;
    for (const [id, cwe] of Object.entries(table)) if (Array.isArray(cwe)) out.set(id, cwe);
  }
  return out;
}

export function loadRemediationRules(path = process.env.CW_REMEDIATION_RULES || join(ROOT, 'manifests/remediation-rules.json')) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const v = validateAgainstSchema(doc, { path: join(ROOT, 'schema/remediation-rules.schema.json') });
  if (v.errors.length) throw new Error(`${path}: not a valid remediation rule table: ${v.errors[0]}`);
  return doc;
}

// ── result helpers ──────────────────────────────────────────────────────────

const locOf = (res) => {
  const pl = res.locations && res.locations[0] && res.locations[0].physicalLocation;
  if (!pl || !pl.artifactLocation || !pl.artifactLocation.uri) return { uri: null, line: 0 };
  return { uri: posix(decodeURIComponent(pl.artifactLocation.uri)), line: (pl.region && Number(pl.region.startLine)) || 0 };
};
/** The line-free identity of a result: its fingerprint without the occurrence counter, else rule and file. */
const identityOf = (res) => {
  const fp = res.partialFingerprints && res.partialFingerprints[FINGERPRINT_KEY];
  if (fp) return String(fp).replace(/:\d+$/, '');
  return sha(`${res.ruleId}|${locOf(res).uri || ''}`);
};
/** The scanner's own rule name inside an exported id: `sast/manifests.semgrep-classes.cw-x` -> `manifests.semgrep-classes.cw-x`. */
const ruleNameOf = (ruleId) => localRuleId(String(ruleId || '').replace(/^[a-z-]+\//, ''));
const tailOf = (name) => String(name).split('.').pop();

// ── stage 1-3: parse, languages, site ───────────────────────────────────────

function readCache(dir) {
  if (!dir) return { entries: {}, state: 'off' };
  const path = join(dir, 'parse-cache.json');
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { entries: {}, state: 'cold' };
    return { entries: {}, state: `unreadable (${e.code || e.message})` };
  }
  try {
    const doc = JSON.parse(raw);
    if (doc.parser !== PARSER_VERSION || doc.pipeline !== PIPELINE_VERSION || typeof doc.entries !== 'object') return { entries: {}, state: 'stale' };
    return { entries: doc.entries, state: 'warm' };
  } catch { return { entries: {}, state: 'unparseable' }; }
}

/** Tracked files when the path is a git work tree, else a walk that honours the shared exclusion list. */
export function siteFiles(repo) {
  const r = scannedGit(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (!r.error && r.status === 0) {
    const files = r.stdout.split('\0').filter(Boolean).map(posix).filter(maybeSource).sort();
    return { files: files.slice(0, MAX_SITE_FILES), via: 'git', truncated: Math.max(0, files.length - MAX_SITE_FILES) };
  }
  const skip = repoDirExcluder(repo);
  const files = [];
  const walk = (rel) => {
    let names;
    try { names = readdirSync(join(repo, rel), { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const d of names.sort((a, b) => cmp(a.name, b.name))) {
      const p = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { if (d.name !== '.git' && !skip(p)) walk(p); } else if (d.isFile() && maybeSource(p)) files.push(p);
    }
  };
  walk('');
  return { files: files.slice(0, MAX_SITE_FILES), via: 'walk', truncated: Math.max(0, files.length - MAX_SITE_FILES) };
}

function parseFiles(repo, files, cache) {
  const parsed = new Map();
  const used = {};
  const stats = { files: files.length, parsed: 0, cached: 0, skipped: [] };
  for (const f of files) {
    const abs = join(repo, f);
    // One descriptor for the check and the read, so the file cannot be swapped between them; O_NOFOLLOW
    // refuses a link at the last component, so a link in the tree never reads a file outside it.
    let fd;
    try { fd = openSync(abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW || 0)); } catch (e) {
      stats.skipped.push({ file: f, why: e.code === 'ENOENT' ? 'absent' : e.code === 'ELOOP' ? 'a symbolic link' : `unreadable (${e.code})` });
      continue;
    }
    let buf = null;
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) stats.skipped.push({ file: f, why: 'not a regular file' });
      else if (st.size > MAX_FILE_BYTES) stats.skipped.push({ file: f, why: `over ${MAX_FILE_BYTES} bytes` });
      else {
        buf = readFileSync(fd);
        if (buf.length > MAX_FILE_BYTES) { stats.skipped.push({ file: f, why: `over ${MAX_FILE_BYTES} bytes` }); buf = null; }
      }
    } catch (e) { stats.skipped.push({ file: f, why: `unreadable (${e.code})` }); } finally { closeSync(fd); }
    if (!buf) continue;
    const key = sha(buf);
    let p = cache.entries[key];
    if (p) stats.cached++;
    else { p = parseSource(f, buf.toString('utf8')); stats.parsed++; }
    used[key] = p;
    parsed.set(f, p);
  }
  return { parsed, used, stats };
}

/** Changed lines per file between the base commit and the work tree; null when there is no base or git cannot answer. */
export function changedLines(repo, base) {
  if (base === false) return { files: null, why: 'the base commit is not available' };
  if (!base) return { files: null, why: 'no base commit' };
  if (!/^[0-9a-f]{7,64}$/i.test(base)) return { files: null, why: 'base is not a commit id' };
  // --relative: paths relative to the scanned path, as the SARIF's are, and nothing outside it. Without it a
  // scanned subdirectory would see repository-root paths, match no result, and take every new marker as old.
  const r = scannedGit(repo, ['diff', '--no-color', '--no-ext-diff', '--relative', '-U0', base, '--']);
  if (r.error || r.status !== 0) return { files: null, why: `git diff against the base failed: ${String(r.stderr || (r.error && r.error.message) || '').trim().split('\n')[0]}` };
  const files = new Map();
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    const f = /^\+\+\+ (?:b\/(.*)|\/dev\/null)$/.exec(line);
    if (f) { cur = f[1] ? posix(f[1]) : null; if (cur && !files.has(cur)) files.set(cur, new Set()); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h && cur) { const s = Number(h[1]); const n = h[2] === undefined ? 1 : Number(h[2]); for (let i = 0; i < n; i++) files.get(cur).add(s + i); }
  }
  // A new file not yet committed is changed on every line; git diff does not list it.
  const u = scannedGit(repo, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (!u.error && u.status === 0) for (const f of u.stdout.split('\0').filter(Boolean)) files.set(posix(f), ALL_LINES);
  return { files, why: null };
}
const ALL_LINES = { has: () => true };

// ── stage 4-5: weaknesses per node, chains into findings ────────────────────

const innermost = (nodes, line) => {
  let best = nodes[0];
  for (const nd of nodes) if (nd.startLine <= line && line <= nd.endLine && nd.depth >= best.depth && nd.kind !== 'file') best = nd;
  return best;
};

function buildGraph(parsed) {
  const nodes = [];            // { key, file, node }
  const byName = new Map();    // name -> [key]
  for (const [file, p] of parsed) for (const nd of p.nodes) {
    const key = `${file}#${nd.qname}@${nd.startLine}`;
    nodes.push({ key, file, node: nd });
    if (nd.kind !== 'file') { const xs = byName.get(nd.name) || []; xs.push(key); byName.set(nd.name, xs); }
  }
  const index = new Map(nodes.map((n) => [n.key, n]));
  const edges = new Map();     // key -> Set(key)
  let unresolved = 0;
  for (const n of nodes) {
    const out = new Set();
    for (const c of n.node.calls) {
      const cands = byName.get(c) || [];
      const local = cands.filter((k) => index.get(k).file === n.file);
      const pick = local.length ? local : cands;
      if (!pick.length) { unresolved++; continue; }
      if (pick.length > MAX_RESOLVE) continue;
      for (const k of pick) if (k !== n.key) out.add(k);
    }
    edges.set(n.key, out);
  }
  return { nodes, index, edges, unresolved };
}

function entryKeys(parsed) {
  const out = new Map();       // key -> label
  for (const [file, p] of parsed) {
    const ns = p.nodes;
    for (const r of p.routes) {
      const label = `${r.method} ${r.path}`;
      let nd = r.handler ? ns.find((x) => x.name === r.handler) : null;
      if (!nd) nd = ns.find((x) => x.kind !== 'file' && x.startLine > r.line && x.startLine <= r.line + 3);
      if (!nd) nd = innermost(ns, r.line);
      out.set(`${file}#${nd.qname}@${nd.startLine}`, label);
    }
    for (const l of p.inputLines) {
      const nd = innermost(ns, l);
      const k = `${file}#${nd.qname}@${nd.startLine}`;
      if (!out.has(k)) out.set(k, 'request input');
    }
  }
  return out;
}

function reachable(graph, entries) {
  const via = new Map();       // key -> entry label
  for (const [start, label] of [...entries].sort(([a], [b]) => cmp(a, b))) {
    let frontier = [start];
    if (!via.has(start)) via.set(start, label);
    for (let d = 0; d < MAX_REACH && frontier.length; d++) {
      const next = [];
      for (const k of frontier) for (const t of graph.edges.get(k) || []) if (!via.has(t)) { via.set(t, label); next.push(t); }
      frontier = next;
    }
  }
  return via;
}

// ── stage 8: dismissals ─────────────────────────────────────────────────────

/** Reads the dismissals file, from the base commit when there is one, so a pull request cannot dismiss its own findings. */
export function readDismissals(repo, path, base) {
  const rel = posix(path || DISMISSALS_DEFAULT);
  // false: a pull request whose base commit could not be read. The work tree's file is the change's own, so it is not read.
  if (base === false) return { entries: [], state: 'unread', why: 'the base commit is not available, and the change\'s own copy of the file is not trusted' };
  if (rel.startsWith('/') || rel.split('/').includes('..')) return { entries: [], state: 'refused', why: `dismissals path must stay inside the repository: ${rel}` };
  let raw;
  let from;
  if (base) {
    // ./ resolves the path from the scanned directory, which may be below the repository's root.
    const r = scannedGit(repo, ['show', `${base}:./${rel}`]);
    if (r.error) return { entries: [], state: 'unread', why: `git could not run: ${r.error.message}` };
    if (r.status !== 0) {
      const err = String(r.stderr || '');
      if (/does not exist|exists on disk, but not in/.test(err)) return { entries: [], state: 'absent', why: `no ${rel} at the base commit` };
      return { entries: [], state: 'unread', why: `the base commit could not be read: ${err.trim().split('\n')[0]}` };
    }
    raw = r.stdout; from = 'base';
  } else {
    try { raw = readFileSync(join(repo, rel), 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return { entries: [], state: 'absent', why: `no ${rel}` };
      return { entries: [], state: 'unread', why: `${rel}: ${e.code || e.message}` };
    }
    from = 'worktree';
  }
  let doc;
  try { doc = JSON.parse(raw); } catch (e) { return { entries: [], state: 'unparseable', why: `${rel}: ${e.message}` }; }
  if (!doc || doc.version !== 1 || !Array.isArray(doc.dismissals)) return { entries: [], state: 'unparseable', why: `${rel}: expected {"version": 1, "dismissals": [...]}` };
  const entries = [];
  const refused = [];
  doc.dismissals.forEach((d, i) => {
    if (!d || typeof d !== 'object') return refused.push({ index: i, why: 'not an object' });
    if (!d.reason || typeof d.reason !== 'string' || !d.reason.trim()) return refused.push({ index: i, why: 'no reason' });
    if (!d.id && !d.file) return refused.push({ index: i, why: 'needs an id or a file, so it cannot match every finding' });
    if (d.expires && Number.isNaN(Date.parse(d.expires))) return refused.push({ index: i, why: `expires is not a date: ${d.expires}` });
    entries.push({ index: i, id: d.id || null, rule: d.rule || null, file: d.file ? posix(d.file) : null, reason: d.reason.trim(), expires: d.expires || null, by: d.by || null });
  });
  return { entries, refused, state: 'read', from, why: null };
}

const fileMatches = (pattern, uri) => {
  if (!pattern) return true;
  if (!uri) return false;
  if (pattern.endsWith('/**')) return uri.startsWith(pattern.slice(0, -2));
  return uri === pattern;
};

function dismissalFor(entries, { id, finding, ruleId, uri }, now) {
  for (const d of entries) {
    if (d.id && d.id !== id && d.id !== finding) continue;
    if (d.rule && d.rule !== ruleId && d.rule !== ruleNameOf(ruleId) && d.rule !== tailOf(ruleNameOf(ruleId))) continue;
    if (!fileMatches(d.file, uri)) continue;
    if (d.expires && Date.parse(d.expires) <= now) return { d, expired: true };
    return { d, expired: false };
  }
  return null;
}

// ── the pipeline ────────────────────────────────────────────────────────────

const clock = () => ({ cpu: process.cpuUsage(), wall: process.hrtime.bigint() });
const since = (t) => {
  const c = process.cpuUsage(t.cpu);
  return { cpuMs: Math.round((c.user + c.system) / 1000), wallMs: Number((process.hrtime.bigint() - t.wall) / 1000000n) };
};

/**
 * Runs the pipeline over one SARIF log. Returns { sarif, report } without writing; runPipelineFiles writes.
 * opts: repo (scanned tree), base (base commit id; null when there is none, as on a push; false when a
 * pull request's base could not be read), cacheDir (parse cache, or null for none),
 * dismissals (repo-relative path), env (for CW_NOW).
 */
export function runPipeline(sarif, { repo, base = null, cacheDir = null, dismissals = DISMISSALS_DEFAULT, env = process.env } = {}) {
  const timing = {};
  const stages = {};
  const run = sarif.runs && sarif.runs[0];
  if (!run || !Array.isArray(run.results)) throw new Error('the SARIF log has no run with results');
  const results = run.results;
  const rules = ruleIndex(run);
  const changed = changedLines(repo, base);

  // 1-3 parse, languages, site
  let t = clock();
  const cache = readCache(cacheDir);
  const located = [...new Set(results.map((r) => locOf(r).uri).filter(Boolean))];
  let site;
  if (results.length) site = siteFiles(repo);
  else site = { files: changed.files ? [...changed.files.keys()].filter(maybeSource).sort() : [], via: changed.files ? 'changed files' : 'none', truncated: 0 };
  const want = [...new Set([...site.files, ...located.filter(maybeSource)])].sort();
  const { parsed, used, stats } = parseFiles(repo, want, cache);
  timing.parse = since(t);
  stages.parse = { ran: true, scope: results.length ? 'site' : 'changed files only (no results to chain)', via: site.via, truncated: site.truncated, cache: cache.state, ...stats, skipped: stats.skipped.length, skippedFiles: stats.skipped.slice(0, 50) };

  t = clock();
  const languages = {};
  const provenance = { lexed: 0, 'file-only': 0, void: 0 };
  for (const p of parsed.values()) {
    const l = p.lang || 'unknown';
    languages[l] = (languages[l] || 0) + 1;
    provenance[p.provenance]++;
  }
  timing.languages = since(t);
  stages.languages = { ran: true, languages: Object.fromEntries(Object.entries(languages).sort(([a], [b]) => cmp(a, b))), provenance };

  t = clock();
  const graph = buildGraph(parsed);
  const entries = entryKeys(parsed);
  let routes = 0;
  for (const p of parsed.values()) routes += p.routes.length;
  timing.site = since(t);
  stages.site = { ran: true, files: parsed.size, nodes: graph.nodes.length, routes, entries: entries.size, unresolvedCalls: graph.unresolved };

  const report = { version: PIPELINE_VERSION, generatedAt: nowISO(env), stages, timing, findings: [], exclusions: { honoured: 0, underReview: [], refused: [] }, dismissals: null, unmapped: 0 };
  if (!results.length) {
    for (const s of STAGES.slice(3)) { stages[s] = { ran: false, why: 'the baseline produced no results' }; timing[s] = { cpuMs: 0, wallMs: 0 }; }
    auditMarkers(parsed, changed, report);
    return finish(sarif, report, cacheDir, used);
  }

  // 4 weaknesses per node
  t = clock();
  const rows = results.map((res, i) => {
    const { uri, line } = locOf(res);
    const p = uri ? parsed.get(uri) : null;
    let node = null;
    if (p) node = line > 0 ? innermost(p.nodes, line) : p.nodes[0];
    const key = node ? `${uri}#${node.qname}@${node.startLine}` : null;
    return { i, res, uri, line, node, key, id: identityOf(res), rule: rules[res.ruleId] || null };
  });
  const byNode = new Map();
  for (const r of rows) if (r.key) { const xs = byNode.get(r.key) || []; xs.push(r); byNode.set(r.key, xs); }
  timing.weaknesses = since(t);
  stages.weaknesses = { ran: true, results: rows.length, onNodes: rows.filter((r) => r.node && r.node.kind !== 'file').length,
    onFileOnly: rows.filter((r) => r.node && r.node.kind === 'file').length, unlocated: rows.filter((r) => !r.node).length, weakNodes: byNode.size };

  // 5 chains: weak nodes joined when one calls the other, directly or through one node between them
  t = clock();
  const weak = [...byNode.keys()].sort();
  const parent = new Map(weak.map((k) => [k, k]));
  const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) (ra < rb ? parent.set(rb, ra) : parent.set(ra, rb)); };
  const weakSet = new Set(weak);
  for (const k of weak) {
    for (const t1 of graph.edges.get(k) || []) {
      if (weakSet.has(t1)) union(k, t1);
      for (const t2 of graph.edges.get(t1) || []) if (weakSet.has(t2) && t2 !== k) union(k, t2);
    }
  }
  const reach = reachable(graph, entries);
  const groups = new Map();
  for (const k of weak) { const r = find(k); const xs = groups.get(r) || []; xs.push(k); groups.set(r, xs); }
  const findingOf = new Map();
  const findings = [];
  const mk = (members, nodeKeys) => {
    const ids = members.map((r) => r.id).sort();
    const level = members.map((r) => effectiveLevel(r.res, r.rule)).sort((a, b) => LEVEL_RANK[b] - LEVEL_RANK[a])[0];
    const entry = nodeKeys.map((k) => reach.get(k)).filter(Boolean).sort()[0] || null;
    const f = { id: `CWF-${sha(ids.join('|')).slice(0, 12)}`, level, results: members.length, nodes: nodeKeys.sort(), reachableFrom: entry };
    findings.push(f);
    for (const r of members) findingOf.set(r.i, f);
  };
  for (const ks of groups.values()) mk(ks.flatMap((k) => byNode.get(k)), ks);
  for (const r of rows) if (!r.key) mk([r], []);
  findings.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || (b.results - a.results) || cmp(a.id, b.id));
  timing.chains = since(t);
  stages.chains = { ran: true, findings: findings.length, chained: findings.filter((f) => f.nodes.length > 1).length, reachableFromEntry: findings.filter((f) => f.reachableFrom).length };

  // 6 map to CW and CWE
  t = clock();
  const classes = loadClassTable();
  const ruleCwe = loadRuleCwe();
  for (const r of rows) {
    const name = ruleNameOf(r.res.ruleId);
    const cw = classes.byRule.get(tailOf(name)) || classes.byRule.get(name) || null;
    const cwe = new Set(cweOf(r.rule));
    let cweVia = cwe.size ? 'rule' : null;
    if (cw) for (const c of cw.cwe) { if (!cwe.has(c)) cweVia = cweVia || 'class-manifest'; cwe.add(c); }
    for (const c of ruleCwe.get(name) || ruleCwe.get(tailOf(name)) || []) { if (!cwe.has(c)) cweVia = cweVia || 'ruleId-cwe'; cwe.add(c); }
    r.cwe = [...cwe].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
    r.cweVia = cweVia;
    if (cw) { r.cw = cw.cls; r.cwVia = 'rule'; }
    else {
      const via = r.cwe.map((c) => classes.cweToClass.get(c)).find(Boolean);
      r.cw = via ? via.cls : null;
      r.cwVia = via ? 'shared-cwe' : null;
    }
    if (!r.cw && !r.cwe.length) report.unmapped++;
  }
  timing.map = since(t);
  stages.map = { ran: true, cw: rows.filter((r) => r.cw).length, cwByRule: rows.filter((r) => r.cwVia === 'rule').length, cwe: rows.filter((r) => r.cwe.length).length, unmapped: report.unmapped };

  // 7 remediation
  t = clock();
  const rem = loadRemediationRules();
  for (const r of rows) {
    let source = null;
    let rule = null;
    if (r.cw && rem.cw[r.cw]) { source = `cw:${r.cw}`; rule = rem.cw[r.cw]; }
    else for (const c of r.cwe) if (rem.cwe[c]) { source = `cwe:${c}`; rule = rem.cwe[c]; break; }
    r.remediation = rule ? { source, action: rule.action, closes: rule.closes, raises: rule.raises, ...(rule.verify ? { verify: rule.verify } : {}) } : null;
  }
  timing.remediation = since(t);
  stages.remediation = { ran: true, suggested: rows.filter((r) => r.remediation).length, noRule: rows.filter((r) => !r.remediation).length };

  // 8 dismissals
  t = clock();
  const dis = readDismissals(repo, dismissals, base);
  const now = Date.parse(nowISO(env));
  const dismissed = [];
  const expired = [];
  for (const r of rows) {
    const hit = dis.entries.length ? dismissalFor(dis.entries, { id: r.id, finding: findingOf.get(r.i).id, ruleId: r.res.ruleId, uri: r.uri }, now) : null;
    if (!hit) continue;
    if (hit.expired) { expired.push({ result: r.id, dismissal: hit.d.index, expires: hit.d.expires }); continue; }
    r.dismissed = hit.d;
    dismissed.push({ result: r.id, dismissal: hit.d.index });
  }
  report.dismissals = { state: dis.state, from: dis.from || null, why: dis.why, refused: dis.refused || [], applied: dismissed.length, expired };
  timing.dismissals = since(t);
  stages.dismissals = { ran: true, state: dis.state, applied: dismissed.length, expired: expired.length, refused: (dis.refused || []).length };

  // 9 exclusions from code comments, read only for files that hold results
  t = clock();
  for (const r of rows) {
    if (!r.uri || r.line <= 0) continue;
    const p = parsed.get(r.uri);
    if (!p) continue;
    for (const b of p.exclusions.blocks) {
      if (r.line < b.startLine || r.line > b.endLine) continue;
      if (b.scope.length && !b.scope.some((s) => s === r.cw || r.cwe.includes(s) || s === r.res.ruleId || s === ruleNameOf(r.res.ruleId) || s === tailOf(ruleNameOf(r.res.ruleId)))) continue;
      const lines = changed.files && changed.files.get(r.uri);
      // On a pull request whose base could not be read, no marker can be shown to predate the change,
      // so each is held under review: it still counts, rather than letting the change excuse itself.
      // The same holds when there is a base but git could not say what the change touched.
      const added = base === false || (!!base && !changed.files) || !!(lines && (lines.has(b.markerLine) || (b.marker === 'start' && lines.has(b.endLine))));
      r.excluded = { ...b, added };
      break;
    }
  }
  auditMarkers(parsed, changed, report);
  timing.exclusions = since(t);

  // write back
  for (const r of rows) {
    const res = r.res;
    const props = res.properties || (res.properties = {});
    const cw = props.commitwork || (props.commitwork = {});
    cw.pipeline = {
      finding: findingOf.get(r.i).id,
      node: r.node ? { name: r.node.qname, kind: r.node.kind, startLine: r.node.startLine, endLine: r.node.endLine } : null,
      cw: r.cw, cwVia: r.cwVia, cwe: r.cwe, cweVia: r.cweVia,
      reachableFrom: findingOf.get(r.i).reachableFrom,
      remediation: r.remediation,
    };
    const supp = [];
    if (r.excluded) {
      supp.push({ kind: 'inSource', status: r.excluded.added ? 'underReview' : 'accepted', justification: r.excluded.reason,
        properties: { marker: `commitwork-exclude-${r.excluded.marker}`, line: r.excluded.markerLine, ...(r.excluded.added ? { addedInThisChange: true } : {}) } });
      if (r.excluded.added) report.exclusions.underReview.push({ file: r.uri, line: r.excluded.markerLine, result: r.id, reason: r.excluded.reason });
      else report.exclusions.honoured++;
    }
    if (r.dismissed) supp.push({ kind: 'external', status: 'accepted', justification: r.dismissed.reason, properties: { dismissal: r.dismissed.index, ...(r.dismissed.by ? { by: r.dismissed.by } : {}) } });
    if (supp.length) res.suppressions = [...(res.suppressions || []), ...supp];
  }
  for (const rule of run.tool.driver.rules || []) {
    const name = ruleNameOf(rule.id);
    const cw = classes.byRule.get(tailOf(name));
    const tags = new Set((rule.properties && rule.properties.tags) || []);
    const cwe = new Set(cweOf(rule));
    if (cw) { tags.add(`cw/${cw.cls}`); for (const c of cw.cwe) cwe.add(c); }
    for (const c of ruleCwe.get(name) || []) cwe.add(c);
    for (const c of cwe) tags.add(`external/cwe/cwe-${c.slice(4)}`);
    if (tags.size) { rule.properties = rule.properties || {}; rule.properties.tags = [...tags].sort(); }
  }
  stages.exclusions = { ran: true, honoured: report.exclusions.honoured, underReview: report.exclusions.underReview.length, refused: report.exclusions.refused.length };
  report.findings = findings.slice(0, 500);
  report.findingsTruncated = Math.max(0, findings.length - 500);
  return finish(sarif, report, cacheDir, used);
}

/** Every refused marker in a parsed file, and every marker the change adds, so a reviewer sees them whether or not they hide a result. */
function auditMarkers(parsed, changed, report) {
  const added = [];
  for (const [file, p] of [...parsed].sort(([a], [b]) => cmp(a, b))) {
    for (const x of p.exclusions.refused) report.exclusions.refused.push({ file, line: x.line, marker: x.marker, why: x.why });
    const lines = changed.files && changed.files.get(file);
    if (!lines) continue;
    for (const b of p.exclusions.blocks) if (lines.has(b.markerLine)) added.push({ file, line: b.markerLine, startLine: b.startLine, endLine: b.endLine, scope: b.scope, reason: b.reason });
  }
  report.exclusions.added = added;
  report.exclusions.changedLines = changed.files ? 'read' : changed.why;
}

function finish(sarif, report, cacheDir, used) {
  const run = sarif.runs[0];
  run.properties = run.properties || {};
  run.properties.commitwork = run.properties.commitwork || {};
  run.properties.commitwork.pipeline = { version: PIPELINE_VERSION, stages: report.stages, findings: report.findings.length,
    unmapped: report.unmapped, exclusions: { honoured: report.exclusions.honoured, underReview: report.exclusions.underReview.length, refused: report.exclusions.refused.length, added: report.exclusions.added.length },
    dismissals: report.dismissals && { state: report.dismissals.state, applied: report.dismissals.applied, expired: report.dismissals.expired.length } };
  report.cpuMs = Object.values(report.timing).reduce((s, x) => s + x.cpuMs, 0);
  return { sarif, report, cache: cacheDir ? { dir: cacheDir, entries: used } : null };
}

/** Reads the SARIF, runs the pipeline, and writes the enriched SARIF, pipeline.json and the parse cache atomically. */
export function runPipelineFiles({ sarifPath, reportDir, repo, base = null, cacheDir = null, dismissals = DISMISSALS_DEFAULT, env = process.env }) {
  const t0 = process.cpuUsage();
  // The shared reader classifies the document first: an absent, empty, unparseable or runs-less file is
  // refused here, never enriched as an empty scan. tool-failed is a valid document whose lanes the export
  // already names as unmeasured, so it is enriched like ok.
  const doc = readSarif(sarifPath);
  if (doc.state !== 'ok' && doc.state !== 'tool-failed') throw new Error(`the SARIF log is ${doc.state}: ${doc.reason}`);
  const sarif = JSON.parse(readFileSync(sarifPath, 'utf8'));
  const out = runPipeline(sarif, { repo: resolve(repo), base, cacheDir, dismissals, env });
  if (out.cache) writeAtomic(join(out.cache.dir, 'parse-cache.json'), JSON.stringify({ parser: PARSER_VERSION, pipeline: PIPELINE_VERSION, entries: out.cache.entries }), { mkdir: true });
  writeAtomic(sarifPath, `${JSON.stringify(out.sarif, null, 2)}\n`);
  const c = process.cpuUsage(t0);
  out.report.totalCpuMs = Math.round((c.user + c.system) / 1000);
  if (reportDir) writeAtomic(join(reportDir, 'pipeline.json'), `${JSON.stringify(out.report, null, 2)}\n`, { mkdir: true });
  return out.report;
}

export const pipelineExists = () => existsSync(join(ROOT, 'manifests/remediation-rules.json'));
