#!/usr/bin/env node
// config-keys.mjs — configuration keys the consuming tool does not recognise. A misspelt or made-up
// key is ignored by the tool that reads the file (or makes it reject the file), so the setting the
// author meant is not in force and nothing says so: `permisions:` in a workflow leaves the token at
// the repository default, `"engine":` in package.json pins no Node version, a misspelt
// compilerOptions flag leaves the compiler at its default. Checks the keys of GitHub Actions
// workflows (top level, `on:` events and their filters, jobs, steps and the mappings under them),
// .github/dependabot.yml, package.json at its top level, and tsconfig/jsconfig compilerOptions,
// against the curated allowlists in manifests/config-keys.json. Reports rule ids, paths, KEY NAMES
// and JSON pointers — never a configured value. A file that does not parse is named with its reason
// and makes the report partial, never clean.
//   node bin/config-keys.mjs [rootDir]        exit 0 ran · 2 could not run
//   env, read at call time: CW_CONFIG_KEYS_ROOT (overrides rootDir), CW_CONFIG_KEYS_LISTS (the
//   allowlist file), CW_CONFIG_KEYS_MAX_BYTES (per-file cap, default 1 MiB), and the extra-key lists
//   CW_CONFIG_KEYS_WORKFLOW_EXTRA, CW_CONFIG_KEYS_DEPENDABOT_EXTRA, CW_CONFIG_KEYS_PACKAGE_EXTRA,
//   CW_CONFIG_KEYS_TSCONFIG_EXTRA (comma-separated key names added to every list of that kind)
import { readFileSync, readdirSync, lstatSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main.mjs';
import { parseYaml, WORKFLOWS_DIR } from './actions-gaps.mjs';
import { parseJsonc } from './agent-config.mjs';
import { repoDirExcluder } from './scan-exclusions.mjs';

// CWE-1188 (Initialization of a Resource with an Insecure Default): an unrecognised key is dropped,
// so the resource it was meant to configure starts from the tool's default — the default token
// permissions, a non-strict compiler, an unpinned engine — and the default is what was meant to be
// replaced. CWE-16 (Configuration) is a category and not for mapping.
const RULES = [
  ['config-unknown-key-workflow', 'CWE-1188', 'med'],
  ['config-unknown-key-tsconfig', 'CWE-1188', 'med'],
  ['config-unknown-key-dependabot', 'CWE-1188', 'med'],
  ['config-unknown-key-package', 'CWE-1188', 'low'],
];
export const RULE_CWE = Object.freeze(Object.fromEntries(RULES.map(([rule, cwe]) => [rule, cwe])));
export const RULE_SEV = Object.freeze(Object.fromEntries(RULES.map(([rule, , sev]) => [rule, sev])));

export const KINDS = Object.freeze(['workflow', 'dependabot', 'package', 'tsconfig']);
const RULE_OF = Object.freeze({
  workflow: 'config-unknown-key-workflow', dependabot: 'config-unknown-key-dependabot',
  package: 'config-unknown-key-package', tsconfig: 'config-unknown-key-tsconfig',
});
const KIND_LABEL = Object.freeze({ workflow: 'GitHub Actions', dependabot: 'Dependabot', package: 'npm', tsconfig: 'TypeScript' });
export const DEPENDABOT_FILES = Object.freeze(['.github/dependabot.yml', '.github/dependabot.yaml']);
const TSCONFIG_RE = /^[jt]sconfig(?:\.[^/]+)?\.json$/i;

const here = dirname(fileURLToPath(import.meta.url));
export const listsPath = () => process.env.CW_CONFIG_KEYS_LISTS || join(here, '..', 'manifests', 'config-keys.json');
const maxBytes = () => {
  const n = Number(process.env.CW_CONFIG_KEYS_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 1024 * 1024;
};
const MAX_SHOWN_KEY = 120;
const shownKey = (k) => (k.length > MAX_SHOWN_KEY ? `${k.slice(0, MAX_SHOWN_KEY)}…` : k);

// ── the allowlists ───────────────────────────────────────────────────────────────────────────────
const isHttpsUrl = (s) => typeof s === 'string' && /^https:\/\/[^\s/]+\/\S*$/.test(s);
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Every problem with an allowlist document, as strings; [] when it is usable. */
export function listProblems(doc) {
  const out = [];
  if (!doc || typeof doc !== 'object' || !doc.lists || typeof doc.lists !== 'object') return ['no `lists` object'];
  for (const [id, l] of Object.entries(doc.lists)) {
    if (!l || typeof l !== 'object') { out.push(`${id}: not an object`); continue; }
    if (!isDay(l.checkedAt)) out.push(`${id}: checkedAt is not a YYYY-MM-DD date`);
    if (!isHttpsUrl(l.source)) out.push(`${id}: source is not an https URL`);
    if (!Array.isArray(l.keys) || l.keys.some((k) => typeof k !== 'string' || !k)) out.push(`${id}: keys is not a list of names`);
    if (l.extraEnv !== undefined && !/^CW_[A-Z0-9_]+$/.test(String(l.extraEnv))) out.push(`${id}: extraEnv is not a CW_* name`);
  }
  return out;
}

const extraKeys = (name) => (name ? String(process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean) : []);

/** The allowlists, with each list's extra-key variable applied; read at call time, throws when unusable. */
export function loadLists(path = listsPath()) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const problems = listProblems(doc);
  if (problems.length) throw new Error(`${path}: ${problems.slice(0, 5).join('; ')}`);
  const lists = new Map();
  for (const [id, l] of Object.entries(doc.lists)) {
    const ci = l.caseInsensitive === true;
    const norm = (k) => (ci ? k.toLowerCase() : k);
    const keys = [...new Set([...l.keys, ...extraKeys(l.extraEnv)])];
    lists.set(id, {
      id, keys, caseInsensitive: ci, nearMissOnly: l.nearMissOnly === true,
      allowPrefixes: Array.isArray(l.allowPrefixes) ? l.allowPrefixes.map(String) : [],
      set: new Set(keys.map(norm)), norm,
    });
  }
  return lists;
}

// ── nearest known key ────────────────────────────────────────────────────────────────────────────
/** Optimal-string-alignment distance (a swap of two neighbours costs one), or limit+1 once past limit. */
export function editDistance(a, b, limit = 2) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return limit + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** The known key nearest to `key` (distance ≤ 2, compared case-blind, ties alphabetical), or null. */
export function nearestKey(key, keys) {
  const k = key.toLowerCase();
  let best = null;
  let bestD = 3;
  for (const cand of [...keys].sort()) {
    const d = editDistance(k, cand.toLowerCase(), 2);
    if (d < bestD && d < key.length) { best = cand; bestD = d; }
  }
  return best;
}

// ── pointers and node helpers ────────────────────────────────────────────────────────────────────
const esc = (s) => String(s).replace(/~/g, '~0').replace(/\//g, '~1');
export const pointerOf = (segments) => (segments.length ? `/${segments.map(esc).join('/')}` : '');

const yMap = (n) => (n && n.type === 'map' ? n : null);
const yKeys = (n) => (yMap(n) ? [...n.entries.keys()] : []);
const yGet = (n, k) => (yMap(n) ? n.entries.get(k) : undefined);
const yEach = (n) => (yMap(n) ? [...n.entries] : []);
const ySeq = (n) => (n && n.type === 'seq' ? n.items : []);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ── the walker: one checker per file, each finding keyed on (rule, path, pointer) ────────────────
function checker(lists, kind, path, findings) {
  const rule = RULE_OF[kind];
  // `at` places a key that is a scalar value (an event named in `on: push` or `on: [push]`) at its own pointer
  return (listId, keys, segments, where, at = null) => {
    const l = lists.get(listId);
    if (!l) throw new Error(`allowlist ${listId} is missing`);
    for (const key of keys) {
      if (l.set.has(l.norm(key)) || l.allowPrefixes.some((p) => key.startsWith(p))) continue;
      const suggestion = nearestKey(key, l.keys);
      if (l.nearMissOnly && !suggestion) continue;
      const pointer = at ?? pointerOf([...segments, key]);
      const shown = shownKey(key);
      findings.push({
        rule, path, sev: RULE_SEV[rule], cwe: RULE_CWE[rule], key: shown, pointer, list: listId,
        ...(suggestion ? { suggestion } : {}),
        detail: `${KIND_LABEL[kind]} does not recognise "${shown}" in ${where}${suggestion ? `; did you mean "${suggestion}"?` : ''}`,
      });
    }
  };
}

const NAMED = (check, listId, node, segments, where) => {
  for (const [name, def] of yEach(node)) check(listId, yKeys(def), [...segments, name], where);
};

function walkPermissions(check, node, segments) {
  if (yMap(node)) check('workflow.permissions', yKeys(node), segments, 'a permissions block');
}
function walkConcurrency(check, node, segments) {
  if (yMap(node)) check('workflow.concurrency', yKeys(node), segments, 'a concurrency block');
}
function walkDefaults(check, node, segments) {
  if (!yMap(node)) return;
  check('workflow.defaults', yKeys(node), segments, 'a defaults block');
  const run = yGet(node, 'run');
  if (yMap(run)) check('workflow.defaults-run', yKeys(run), [...segments, 'run'], 'defaults.run');
}
function walkContainer(check, listId, node, segments, where) {
  if (!yMap(node)) return;
  check(listId, yKeys(node), segments, where);
  const cred = yGet(node, 'credentials');
  if (yMap(cred)) check('workflow.credentials', yKeys(cred), [...segments, 'credentials'], 'container credentials');
}

function walkOn(check, on) {
  if (!on) return;
  if (on.type === 'scalar') {
    if (on.value) check('workflow.on', [String(on.value)], [], 'the on: events', '/on');
    return;
  }
  if (on.type === 'seq') {
    on.items.forEach((item, i) => {
      if (item.type === 'scalar' && item.value) check('workflow.on', [String(item.value)], [], 'the on: events', pointerOf(['on', String(i)]));
    });
    return;
  }
  check('workflow.on', yKeys(on), ['on'], 'the on: events');
  for (const [ev, def] of yEach(on)) {
    const seg = ['on', ev];
    if (ev === 'schedule') {
      ySeq(def).forEach((item, i) => { if (yMap(item)) check('workflow.schedule', yKeys(item), [...seg, String(i)], 'a schedule entry'); });
      continue;
    }
    if (!yMap(def)) continue;
    const listId = `workflow.on.${ev}`;
    // an unknown event was reported above; its filters have no list to be read against
    if (!check.has(listId)) continue;
    check(listId, yKeys(def), seg, `the ${ev} trigger`);
    if (ev === 'workflow_dispatch') NAMED(check, 'workflow.dispatch-input', yGet(def, 'inputs'), [...seg, 'inputs'], 'a workflow_dispatch input');
    if (ev === 'workflow_call') {
      NAMED(check, 'workflow.call-input', yGet(def, 'inputs'), [...seg, 'inputs'], 'a workflow_call input');
      NAMED(check, 'workflow.call-output', yGet(def, 'outputs'), [...seg, 'outputs'], 'a workflow_call output');
      NAMED(check, 'workflow.call-secret', yGet(def, 'secrets'), [...seg, 'secrets'], 'a workflow_call secret');
    }
  }
}

function walkJob(check, id, job) {
  const seg = ['jobs', id];
  const reusable = yGet(job, 'uses') !== undefined;
  check(reusable ? 'workflow.reusable-job' : 'workflow.job', yKeys(job), seg, reusable ? 'a reusable-workflow job' : 'a job');
  walkPermissions(check, yGet(job, 'permissions'), [...seg, 'permissions']);
  walkConcurrency(check, yGet(job, 'concurrency'), [...seg, 'concurrency']);
  const strategy = yGet(job, 'strategy');
  if (yMap(strategy)) check('workflow.strategy', yKeys(strategy), [...seg, 'strategy'], 'a strategy block');
  if (reusable) return;
  walkDefaults(check, yGet(job, 'defaults'), [...seg, 'defaults']);
  const runsOn = yGet(job, 'runs-on');
  if (yMap(runsOn)) check('workflow.runs-on', yKeys(runsOn), [...seg, 'runs-on'], 'a runs-on mapping');
  const env = yGet(job, 'environment');
  if (yMap(env)) check('workflow.environment', yKeys(env), [...seg, 'environment'], 'an environment mapping');
  walkContainer(check, 'workflow.container', yGet(job, 'container'), [...seg, 'container'], 'a job container');
  for (const [name, svc] of yEach(yGet(job, 'services'))) walkContainer(check, 'workflow.service', svc, [...seg, 'services', name], 'a service container');
  ySeq(yGet(job, 'steps')).forEach((step, i) => {
    if (yMap(step)) check('workflow.step', yKeys(step), [...seg, 'steps', String(i)], 'a step');
  });
}

/** Findings for one parsed workflow (the reader in bin/actions-gaps.mjs). */
export function scanWorkflowKeys(path, doc, lists) {
  const findings = [];
  const check = checker(lists, 'workflow', path, findings);
  check.has = (id) => lists.has(id);
  check('workflow.top', yKeys(doc), [], 'the top level of a workflow');
  walkOn(check, yGet(doc, 'on'));
  walkPermissions(check, yGet(doc, 'permissions'), ['permissions']);
  walkConcurrency(check, yGet(doc, 'concurrency'), ['concurrency']);
  walkDefaults(check, yGet(doc, 'defaults'), ['defaults']);
  for (const [id, job] of yEach(yGet(doc, 'jobs'))) if (yMap(job)) walkJob(check, id, job);
  return findings;
}

/** Findings for one parsed dependabot.yml. */
export function scanDependabotKeys(path, doc, lists) {
  const findings = [];
  const check = checker(lists, 'dependabot', path, findings);
  check('dependabot.top', yKeys(doc), [], 'the top level of dependabot.yml');
  ySeq(yGet(doc, 'updates')).forEach((u, i) => {
    if (!yMap(u)) return;
    const seg = ['updates', String(i)];
    check('dependabot.update', yKeys(u), seg, 'an updates entry');
    const sub = (key, listId, where) => { const n = yGet(u, key); if (yMap(n)) check(listId, yKeys(n), [...seg, key], where); };
    sub('schedule', 'dependabot.schedule', 'a schedule block');
    sub('commit-message', 'dependabot.commit-message', 'a commit-message block');
    sub('pull-request-branch-name', 'dependabot.pull-request-branch-name', 'a pull-request-branch-name block');
    sub('cooldown', 'dependabot.cooldown', 'a cooldown block');
    ySeq(yGet(u, 'allow')).forEach((a, j) => { if (yMap(a)) check('dependabot.allow', yKeys(a), [...seg, 'allow', String(j)], 'an allow entry'); });
    ySeq(yGet(u, 'ignore')).forEach((a, j) => { if (yMap(a)) check('dependabot.ignore', yKeys(a), [...seg, 'ignore', String(j)], 'an ignore entry'); });
    NAMED(check, 'dependabot.group', yGet(u, 'groups'), [...seg, 'groups'], 'a group');
  });
  NAMED(check, 'dependabot.registry', yGet(doc, 'registries'), ['registries'], 'a registry');
  for (const [name, g] of yEach(yGet(doc, 'multi-ecosystem-groups'))) {
    if (!yMap(g)) continue;
    const seg = ['multi-ecosystem-groups', name];
    check('dependabot.multi-ecosystem-group', yKeys(g), seg, 'a multi-ecosystem group');
    const s = yGet(g, 'schedule');
    if (yMap(s)) check('dependabot.schedule', yKeys(s), [...seg, 'schedule'], 'a schedule block');
  }
  return findings;
}

/** Findings for one parsed package.json (top level only: below it, keys belong to each tool). */
export function scanPackageKeys(path, doc, lists) {
  const findings = [];
  if (isObj(doc)) checker(lists, 'package', path, findings)('package.top', Object.keys(doc), [], 'the top level of package.json');
  return findings;
}

/** Findings for one parsed tsconfig/jsconfig: near-misses at the top level, every unknown compilerOptions key. */
export function scanTsconfigKeys(path, doc, lists) {
  const findings = [];
  if (!isObj(doc)) return findings;
  const check = checker(lists, 'tsconfig', path, findings);
  check('tsconfig.top', Object.keys(doc), [], 'the top level of a tsconfig');
  if (isObj(doc.compilerOptions)) check('tsconfig.compilerOptions', Object.keys(doc.compilerOptions), ['compilerOptions'], 'compilerOptions');
  return findings;
}

// ── the walk ─────────────────────────────────────────────────────────────────────────────────────
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** package.json and [jt]sconfig*.json under root, outside the shared exclusions, as root-relative paths. Links are not followed. */
function findTreeFiles(root, unreadable, links) {
  const excluded = repoDirExcluder(root);
  const out = { package: [], tsconfig: [] };
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    let names;
    try { names = readdirSync(join(root, rel)); } catch (e) { unreadable.push({ path: rel || '.', code: e.code || 'EUNKNOWN' }); continue; }
    for (const name of names.sort()) {
      const r = rel ? `${rel}/${name}` : name;
      let st;
      try { st = lstatSync(join(root, r)); } catch (e) { unreadable.push({ path: r, code: e.code || 'EUNKNOWN' }); continue; }
      if (st.isSymbolicLink()) {
        if (name === 'package.json' || TSCONFIG_RE.test(name)) links.push(r);
        continue;
      }
      if (st.isDirectory()) { if (!excluded(r)) stack.push(r); continue; }
      if (!st.isFile()) continue;
      if (name === 'package.json') out.package.push(r);
      else if (TSCONFIG_RE.test(name)) out.tsconfig.push(r);
    }
  }
  return { files: out, nestedCheckouts: excluded.nestedCheckouts(), undetermined: excluded.undetermined() };
}

function workflowFiles(root) {
  let names;
  try { names = readdirSync(join(root, WORKFLOWS_DIR)); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
  // GitHub reads workflow files from the top of .github/workflows only, so neither does this.
  return names.filter((n) => /\.ya?ml$/i.test(n)).sort().map((n) => `${WORKFLOWS_DIR}/${n}`);
}

const SCANNERS = {
  workflow: { parse: 'yaml', scan: scanWorkflowKeys },
  dependabot: { parse: 'yaml', scan: scanDependabotKeys },
  package: { parse: 'json', scan: scanPackageKeys },
  tsconfig: { parse: 'jsonc', scan: scanTsconfigKeys },
};

function parseAs(how, text) {
  if (how === 'yaml') {
    const doc = parseYaml(text);
    if (doc.type !== 'map') throw new Error('top level is not a mapping');
    return doc;
  }
  if (how === 'json') {
    const doc = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!isObj(doc)) throw new Error('top level is not an object');
    return doc;
  }
  const r = parseJsonc(text.replace(/^\uFEFF/, ''));
  if (r.error) throw new Error(r.error);
  if (!isObj(r.value)) throw new Error('top level is not an object');
  return r.value;
}

/** Scan one target root. Pure over the filesystem and the allowlists; the output is byte-stable for the same tree. */
export function scanConfigKeys(root, { lists = loadLists() } = {}) {
  const cap = maxBytes();
  const findings = [];
  const unparseable = [];
  const unreadable = [];
  const skipped = [];
  const links = [];
  const scannedByKind = Object.fromEntries(KINDS.map((k) => [k, 0]));
  const tree = findTreeFiles(root, unreadable, links);
  const targets = [
    ...workflowFiles(root).map((p) => ['workflow', p]),
    ...DEPENDABOT_FILES.map((p) => ['dependabot', p]),
    ...tree.files.package.map((p) => ['package', p]),
    ...tree.files.tsconfig.map((p) => ['tsconfig', p]),
  ];
  for (const [kind, rel] of targets) {
    const p = join(root, rel);
    let st;
    try { st = lstatSync(p); } catch (e) {
      if (e.code === 'ENOENT' && kind === 'dependabot') continue;
      unreadable.push({ path: rel, code: e.code || 'EUNKNOWN' }); continue;
    }
    if (st.isSymbolicLink()) { links.push(rel); continue; }
    if (!st.isFile()) continue;
    if (st.size > cap) { skipped.push({ path: rel, why: `over ${cap} bytes` }); continue; }
    let text;
    try { text = readFileSync(p, 'utf8'); } catch (e) { unreadable.push({ path: rel, code: e.code || 'EUNKNOWN' }); continue; }
    let doc;
    try { doc = parseAs(SCANNERS[kind].parse, text); } catch (e) { unparseable.push({ path: rel, kind, why: String(e.message).slice(0, 200) }); continue; }
    scannedByKind[kind]++;
    findings.push(...SCANNERS[kind].scan(rel, doc, lists));
  }

  findings.sort((a, b) => cmp(a.path, b.path) || cmp(a.rule, b.rule) || cmp(a.pointer, b.pointer));
  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const filesScanned = KINDS.reduce((n, k) => n + scannedByKind[k], 0);
  const partialReasons = [
    ...(unparseable.length ? [`${unparseable.length} unparseable`] : []),
    ...(unreadable.length ? [`${unreadable.length} unreadable`] : []),
    ...(skipped.length ? [`${skipped.length} over the size cap`] : []),
    ...(links.length ? [`${links.length} config file links not followed`] : []),
  ];
  const summary = {
    findings: findings.length,
    byRule,
    filesScanned,
    filesScannedByKind: scannedByKind,
    filesExamined: filesScanned + unparseable.length + unreadable.length + skipped.length + links.length,
    unparseable: unparseable.length,
    unparseableFiles: unparseable.sort((a, b) => cmp(a.path, b.path)),
    unreadable: unreadable.length,
    unreadableFiles: unreadable.sort((a, b) => cmp(a.path, b.path)),
    skipped: skipped.length,
    skippedFiles: skipped.sort((a, b) => cmp(a.path, b.path)),
    linksNotFollowed: [...new Set(links)].sort(),
    nestedCheckouts: tree.nestedCheckouts,
    // directories whose nested-checkout probe could not stat .git: walked, and named here
    undeterminedDirs: tree.undetermined,
    partial: partialReasons.length > 0,
    ...(partialReasons.length ? { partialReasons } : {}),
    void: filesScanned === 0,
  };
  if (filesScanned === 0) {
    summary.voidReason = summary.filesExamined
      ? 'configuration files are present but none could be read or parsed — a stated void, not a clean tree'
      : 'no workflow, dependabot.yml, package.json or tsconfig/jsconfig in this tree — a stated void, not a clean tree';
  }
  return { tool: 'config-keys', summary, findings };
}

function main() {
  const root = resolve(process.env.CW_CONFIG_KEYS_ROOT || process.argv[2] || '.');
  let st;
  try { st = statSync(root); } catch (e) { process.stderr.write(`config-keys: cannot read ${root}: ${e.code || e.message}\n`); process.exit(2); }
  if (!st.isDirectory()) { process.stderr.write(`config-keys: ${root} is not a directory\n`); process.exit(2); }
  let out;
  try { out = scanConfigKeys(root); } catch (e) { process.stderr.write(`config-keys: ${e.code || ''} ${e.message}\n`); process.exit(2); }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) main();
