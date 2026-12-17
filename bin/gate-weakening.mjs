#!/usr/bin/env node
// usage: gate-weakening.mjs [repoDir]
// env: CW_GATE_WEAKENING_DEPTH (commits read, default 200), CW_GATE_WEAKENING_MAX_BYTES (bound on the diff text
//      git may return, default 268435456; a history whose relevant diffs exceed it is could-not-run, never a partial read)
// exit: 0 ran, or wrote a void report because the history holds no commits · 2 could not run (not a git repository,
//      git failed, a bad env value, the diff bound exceeded, or a shallow clone whose boundary falls inside the window)
// writes: JSON to stdout {tool, summary:{findings, byRule, filesScanned, commitsScanned, depth, branch, shallow, changesExamined,
//      unmeasured, unmeasuredDetail, ...}, findings:[{rule, path, sha, sev, cwe, detail}]}
//
// Changes that weaken the checks guarding the code, read from the last N commits: a test file deleted or
// emptied, a skip or focus marker added, assertions dropped while the code under test changed, a CI step
// allowed to fail, a CI job gated off or its matrix narrowed, a coverage or required-review threshold lowered.
// The report carries sha, rule, severity, CWE, path and counts only: no subjects, bodies, names or emails.
import { scannedGit } from './lib/git-env.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseYaml } from './actions-gaps.mjs';
import { isMainModule } from '../lib/is-main.mjs';

export const TOOL = 'gate-weakening';

export const RULE_CWE = Object.freeze({
  'test-file-deleted': 'CWE-693',
  'test-skip-added': 'CWE-561',
  'assertion-count-drop': 'CWE-693',
  'ci-continue-on-error': 'CWE-390',
  'ci-job-disabled': 'CWE-693',
  'threshold-lowered': 'CWE-693',
});
export const RULE_SEV = Object.freeze({
  'test-file-deleted': 'med',
  'test-skip-added': 'med',
  'assertion-count-drop': 'low',
  'ci-continue-on-error': 'med',
  'ci-job-disabled': 'med',
  'threshold-lowered': 'med',
});
export const RULES = Object.freeze(Object.keys(RULE_CWE));

const FIELD = '\x1f';
const RECORD = '\x1e';
const DEFAULT_DEPTH = 200;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
// fact: a blob past this size is not parsed for test cases or a matrix / it is named under unmeasuredDetail instead (expiry: never, prev: not built)
const MAX_BLOB_BYTES = 2 * 1024 * 1024;

export class CouldNotRun extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

const firstLine = (s) => String(s || '').split('\n')[0].trim();

function git(repo, args, opts = {}) {
  const r = scannedGit(repo, args, { maxBuffer: opts.maxBuffer || 64 * 1024 * 1024, ...opts });
  if (r.error) {
    if (r.error.code === 'ENOBUFS') return { status: 'ENOBUFS', stdout: '', stderr: 'output exceeded the bound' };
    return { status: 127, stdout: '', stderr: String(r.error.message || r.error) };
  }
  return { status: r.status, stdout: r.stdout == null ? '' : r.stdout, stderr: String(r.stderr || '') };
}

function positiveInt(env, name, dflt) {
  const raw = env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new CouldNotRun(`${name} must be a positive integer, got '${raw}'`);
  return n;
}

// ── path classes ─────────────────────────────────────────────────────────────────────────────────
const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rb|java|kts?|scala|groovy|cs|fs|vb|php|rs|swift|mm?|c|cc|cpp|cxx|hh?|hpp|ex|exs|erl|clj[sc]?|dart|lua|pl|pm|r|jl|hs|ml|elm|sh|bash|bats|zig|nim|cr)$/i;
// fact: a fixture or snapshot under a test directory is data the tests read, not a test / deleting one is not a deleted check (expiry: never, prev: not built)
const NOT_TEST_SEGMENT = /(?:^|\/)(?:fixtures?|__fixtures__|testdata|__snapshots__|snapshots?|__mocks__|vendor|node_modules|third_party)\//i;
const TEST_DIR = /(?:^|\/)(?:tests?|__tests__|specs?)\//i;
export const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/** A test file by path convention: *.test.*, *.spec.*, *_test.*, *_spec.*, test_*.py, *Spec.* / *Test.*, or a code file under test/ tests/ __tests__/ spec/. */
export function isTestPath(p) {
  const path = String(p || '');
  if (NOT_TEST_SEGMENT.test(path)) return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (!CODE_EXT.test(base)) return false;
  if (/\.(?:test|spec)\./i.test(base)) return true;
  if (/_(?:test|spec)\.[^.]+$/i.test(base)) return true;
  if (/^test_.+\.py$/i.test(base)) return true;
  if (/[a-z0-9](?:Spec|Test|Tests)\.[^.]+$/.test(base)) return true;
  return TEST_DIR.test(path);
}
export const isCodePath = (p) => CODE_EXT.test(String(p || '')) && !NOT_TEST_SEGMENT.test(String(p || ''));

const THRESHOLD_FILE = /(?:^|\/)(?:package\.json|(?:jest|vitest|vite|karma)\.conf(?:ig)?\.[cm]?[jt]s(?:on)?|\.nycrc(?:\.json|\.ya?ml)?|\.c8rc(?:\.json)?|\.coveragerc|pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini|Makefile|[.]?codecov\.ya?ml|pom\.xml|build\.gradle(?:\.kts)?|noxfile\.py|[Jj]ustfile)$|^\.github\/.+\.ya?ml$/;
// a required-review count lives in a probot settings file, a Terraform branch-protection block or a ruleset export
const REVIEW_FILE = /(?:^|\/)(?:[^/]+\.tf|[^/]*(?:branch[-_]?protection|ruleset|settings)[^/]*\.(?:ya?ml|json|toml))$/i;
const isReviewPath = (p) => REVIEW_FILE.test(String(p || '')) && !isTestPath(p);
export const isThresholdPath = (p) => THRESHOLD_FILE.test(String(p || '')) || isReviewPath(p);

// pathspecs that bound the patch read to the files the rules judge; deletions and the
// non-test-code signal come from the name-status read, which is unbounded by path
const PATCH_PATHSPECS = [
  ':(glob)**/*.test.*', ':(glob)**/*.spec.*', ':(glob)**/*_test.*', ':(glob)**/*_spec.*', ':(glob)**/test_*.py',
  ':(glob)**/*Spec.*', ':(glob)**/*Test.*', ':(glob)**/*Tests.*',
  ':(glob)**/test/**', ':(glob)**/tests/**', ':(glob)**/__tests__/**', ':(glob)**/spec/**', ':(glob)**/specs/**',
  ':(glob).github/**', ':(glob)**/package.json', ':(glob)**/*.config.*', ':(glob)**/*.conf.*', ':(glob)**/.nycrc*', ':(glob)**/.c8rc*',
  ':(glob)**/.coveragerc', ':(glob)**/pyproject.toml', ':(glob)**/setup.cfg', ':(glob)**/tox.ini', ':(glob)**/pytest.ini',
  ':(glob)**/Makefile', ':(glob)**/*codecov.y*ml', ':(glob)**/pom.xml', ':(glob)**/build.gradle*', ':(glob)**/noxfile.py',
  ':(glob)**/[Jj]ustfile', ':(glob)**/*.tf', ':(glob)**/*branch*protection*', ':(glob)**/*ruleset*', ':(glob)**/*settings*',
  ':(exclude,glob)**/package-lock.json', ':(exclude,glob)**/npm-shrinkwrap.json', ':(exclude,glob)**/*.lock',
  ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/vendor/**',
];

// ── line classifiers ─────────────────────────────────────────────────────────────────────────────
const isCommentLine = (s) => /^\s*(?:\/\/|\/\*|\*)/.test(s) || (/^\s*#/.test(s) && !/^\s*#\[/.test(s));
const isImportLine = (s) => /^\s*(?:import\b|from\s+\S+\s+import\b|(?:const|let|var)\s+[\w{}\s,]+=\s*require\s*\()/.test(s);

// [label, pattern, focus] — a focus marker (.only, fit, fdescribe) disables every OTHER test in its scope,
// so it counts in a new test file too; a skip marker counts only where it is added to an existing one
export const SKIP_MARKERS = Object.freeze([
  ['.skip(', /\b(?:it|test|describe|context|suite|specify|scenario|this|t|pytest)\.skip\s*\(/, false],
  ['.only(', /\b(?:it|test|describe|context|suite|specify|scenario)\.only\s*\(/, true],
  ['x-prefix', /(?:^|[^\w$.])x(?:it|describe|test|context|specify)\s*\(/, false],
  ['f-prefix', /(?:^|[^\w$.])f(?:it|describe)\s*\(/, true],
  ['@Disabled', /@Disabled\b/, false],
  ['@Ignore', /@Ignore\b/, false],
  ['@pytest.mark.skip', /@pytest\.mark\.skip(?:if)?\b/, false],
  ['@unittest.skip', /@unittest\.skip\w*/, false],
  ['t.Skip(', /\bt\.Skip(?:f|Now)?\s*\(/, false],
  ['#[ignore]', /#\[ignore\b/, false],
  ['skip: true', /\bskip\s*:\s*true\b/, false],
  ['only: true', /\bonly\s*:\s*true\b/, true],
]);

const ASSERTION = /\bassert\w*\b|\bexpect\s*\(|\.should\b|\bshould\.\w|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\brequire\.[A-Z]\w*\s*\(|\bXCTAssert\w*|\bverify\s*\(/g;
const TEST_CASE = /(?:^|[^\w$.])(?:it|test|specify|scenario)\s*(?:\.\w+\s*)?\(|\bdef\s+test\w*\s*\(|@(?:Test|ParameterizedTest|RepeatedTest)\b|\bfunc\s+(?:Test|Benchmark|Fuzz)\w*\s*\(|#\[(?:tokio::)?test\b|^\s*it\s+['"]|\bTEST(?:_F|_P)?\s*\(/g;

export function countAssertions(line) {
  if (isCommentLine(line) || isImportLine(line)) return 0;
  return (String(line).match(ASSERTION) || []).length;
}
export function countTestCases(line) {
  if (isCommentLine(line)) return 0;
  return (String(line).match(TEST_CASE) || []).length;
}
/** Skip/focus markers on one line, as labels. */
export function skipMarkers(line, { focusOnly = false } = {}) {
  if (isCommentLine(line)) return [];
  return SKIP_MARKERS.filter(([, re, focus]) => (!focusOnly || focus) && re.test(line)).map(([label]) => label);
}

const CI_SOFT = Object.freeze([
  ['continue-on-error: true', /^\s*(?:-\s+)?continue-on-error\s*:\s*(?:true|'true'|"true"|\$\{\{\s*true\s*\}\})\s*(?:#.*)?$/],
  ['|| true', /\|\|\s*(?:true|:)\s*;?\s*(?:\s#.*)?$/],
  ['|| exit 0', /\|\|\s*exit\s+0\s*;?\s*(?:\s#.*)?$/],
]);
const CI_IF_FALSE = /^\s*(?:-\s+)?if\s*:\s*(?:false|'false'|"false"|(['"]?)\$\{\{\s*false\s*(?:&&[^}]*)?\}\}\1)\s*(?:#.*)?$/;

/** The CI soft-failure kinds a workflow line carries. */
export function ciSoftKinds(line) {
  if (/^\s*#/.test(line)) return [];
  return CI_SOFT.filter(([, re]) => re.test(line)).map(([label]) => label);
}
export const isIfFalse = (line) => !/^\s*#/.test(line) && CI_IF_FALSE.test(line);

const NUM = '(-?\\d+(?:\\.\\d+)?)';
// [key, pattern, appliesTo(path)] — keys are shared across file kinds so a threshold MOVED between a
// config file and a command line in the same commit pairs with itself instead of reading as removed
const isCoverageConfig = (p) => /(?:^|\/)(?:package\.json|(?:jest|vitest|vite|karma)\.conf(?:ig)?\.[cm]?[jt]s(?:on)?|\.nycrc(?:\.json|\.ya?ml)?|\.c8rc(?:\.json)?)$/.test(p);
const isPyCoverageConfig = (p) => /(?:^|\/)(?:\.coveragerc|pyproject\.toml|setup\.cfg|tox\.ini)$/.test(p);
const THRESHOLD_KEYS = Object.freeze([
  ['coverage.$1', new RegExp(`(?:^|[\\s{,"'])(branches|functions|lines|statements)["']?\\s*:\\s*${NUM}`, 'g'), isCoverageConfig],
  ['coverage.$1', new RegExp(`--check-coverage\\b.*?--(branches|functions|lines|statements)[=\\s]+${NUM}`, 'g'), (p) => THRESHOLD_FILE.test(p)],
  ['coverage.$1', new RegExp(`--(branches|functions|lines|statements)[=\\s]+${NUM}.*?--check-coverage\\b`, 'g'), (p) => THRESHOLD_FILE.test(p)],
  ['coverage.fail_under', new RegExp(`\\bfail_under\\s*[=:]\\s*${NUM}`, 'g'), isPyCoverageConfig],
  ['coverage.fail_under', new RegExp(`--fail-under[=\\s]+${NUM}`, 'g'), (p) => THRESHOLD_FILE.test(p)],
  ['pytest.cov-fail-under', new RegExp(`--cov-fail-under[=\\s]+${NUM}`, 'g'), (p) => THRESHOLD_FILE.test(p)],
  ['codecov.target', new RegExp(`\\btarget\\s*:\\s*${NUM}%?`, 'g'), (p) => /(?:^|\/)[.]?codecov\.ya?ml$/.test(p)],
  ['jacoco.minimum', new RegExp(`<minimum>\\s*${NUM}\\s*</minimum>`, 'g'), (p) => /(?:^|\/)pom\.xml$/.test(p)],
  ['jacoco.minimum', new RegExp(`\\bminimum\\s*=\\s*["']?${NUM}`, 'g'), (p) => /(?:^|\/)build\.gradle(?:\.kts)?$/.test(p)],
  ['review.required_approving_review_count', new RegExp(`\\b(?:required_approving_review_count|requiredApprovingReviewCount|approvals_before_merge)["']?\\s*[:=]\\s*${NUM}`, 'g'), (p) => isReviewPath(p) || /^\.github\//.test(p)],
]);

/** [key, number] pairs a threshold-file line declares. */
export function thresholdValues(path, line) {
  if (/^\s*(?:\/\/|#|;)/.test(line)) return [];
  const out = [];
  for (const [key, re, applies] of THRESHOLD_KEYS) {
    if (!applies(path)) continue;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line))) {
      const groups = m.slice(1);
      const value = Number(groups[groups.length - 1]);
      if (Number.isFinite(value)) out.push([key.replace('$1', groups.length > 1 ? groups[0] : ''), value]);
    }
  }
  return out;
}

// ── git output parsers ───────────────────────────────────────────────────────────────────────────
const NAME_FORMAT = `${RECORD}%H${FIELD}%P`;

/** `git log --name-status -z` with NAME_FORMAT → [{sha, parents, changes:[{status, path, from?}]}], in log order. */
export function parseNameStatus(text) {
  const out = [];
  for (const rec of String(text).split(RECORD)) {
    if (!rec) continue;
    const nul = rec.indexOf('\0');
    const head = nul < 0 ? rec : rec.slice(0, nul);
    const [sha, parents = ''] = head.replace(/\n+$/, '').split(FIELD);
    if (!/^[0-9a-f]{7,64}$/.test(sha || '')) continue;
    const changes = [];
    const toks = nul < 0 ? [] : rec.slice(nul + 1).replace(/^\n/, '').split('\0');
    for (let i = 0; i < toks.length;) {
      const status = toks[i];
      if (!status) { i++; continue; }
      if (/^[RC]/.test(status)) { changes.push({ status: status[0], from: toks[i + 1], path: toks[i + 2] }); i += 3; }
      else { changes.push({ status: status[0], path: toks[i + 1] }); i += 2; }
    }
    out.push({ sha, parents: parents.trim() ? parents.trim().split(/\s+/) : [], changes });
  }
  return out;
}

/** git's C-style path quoting undone: "a\\tb\\303\\251" → the bytes it names, as UTF-8. */
export function unquotePath(s) {
  const t = String(s);
  if (!(t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"')) return t;
  const bytes = [];
  const body = t.slice(1, -1);
  const ESC = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue; }
    const n = body[i + 1];
    if (/[0-7]/.test(n)) { bytes.push(parseInt(body.slice(i + 1, i + 4), 8)); i += 3; continue; }
    bytes.push(ESC[n] ?? n.charCodeAt(0)); i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}
const diffPath = (raw) => {
  const s = String(raw).replace(/\t$/, '');
  if (s === '/dev/null') return null;
  const u = unquotePath(s);
  return u.replace(/^[ab]\//, '');
};

/**
 * `git log -p -U0` with a `RS%H` format → Map(sha → Map(path → {added:[], removed:[]})). Hunk bodies are
 * read by the counts in their @@ header, so a content line that itself begins `---` or `+++` stays content.
 */
export function parsePatch(text) {
  const bySha = new Map();
  for (const rec of String(text).split(RECORD)) {
    if (!rec.trim()) continue;
    const lines = rec.split('\n');
    const sha = lines[0].trim();
    if (!/^[0-9a-f]{7,64}$/.test(sha)) continue;
    const files = new Map();
    bySha.set(sha, files);
    let cur = null; let oldLeft = 0; let newLeft = 0; let minus = null;
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i];
      if (oldLeft > 0 || newLeft > 0) {
        if (l.startsWith('-')) { cur.removed.push(l.slice(1)); oldLeft--; continue; }
        if (l.startsWith('+')) { cur.added.push(l.slice(1)); newLeft--; continue; }
        if (l.startsWith(' ')) { oldLeft--; newLeft--; continue; }
        if (l.startsWith('\\')) continue;
        oldLeft = 0; newLeft = 0;
      }
      if (l.startsWith('diff --git ')) { cur = null; minus = null; continue; }
      if (l.startsWith('--- ')) { minus = diffPath(l.slice(4)); continue; }
      if (l.startsWith('+++ ')) {
        const plus = diffPath(l.slice(4));
        const path = plus || minus;
        if (path == null) { cur = null; continue; }
        if (!files.has(path)) files.set(path, { added: [], removed: [] });
        cur = files.get(path);
        continue;
      }
      const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
      if (h && cur) { oldLeft = h[1] === undefined ? 1 : Number(h[1]); newLeft = h[2] === undefined ? 1 : Number(h[2]); }
    }
  }
  return bySha;
}

/** `git cat-file --batch` output → Map(spec → Buffer | null), specs in input order. */
export function parseBatch(buf, specs) {
  const out = new Map();
  let pos = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) { out.set(spec, null); continue; }
    const size = Number(m[2]);
    out.set(spec, m[1] === 'blob' ? buf.subarray(pos, pos + size) : null);
    pos += size + 1;
  }
  return out;
}

// ── matrix comparison ────────────────────────────────────────────────────────────────────────────
const get = (node, key) => (node && node.type === 'map' ? node.entries.get(key) : undefined);
const plain = (node) => {
  if (!node) return null;
  if (node.type === 'scalar') return String(node.value);
  if (node.type === 'seq') return node.items.map(plain);
  return Object.fromEntries([...node.entries.keys()].sort().map((k) => [k, plain(node.entries.get(k))]));
};
const isExpr = (node) => node && node.type === 'scalar' && /\$\{\{/.test(String(node.value));
const multisetMissing = (from, inside) => {
  const pool = new Map();
  for (const v of inside) { const k = JSON.stringify(v); pool.set(k, (pool.get(k) || 0) + 1); }
  let missing = 0;
  for (const v of from) { const k = JSON.stringify(v); if (pool.get(k)) pool.set(k, pool.get(k) - 1); else missing++; }
  return missing;
};

/**
 * Matrix entries a workflow lost between two parsed versions: per job present in both, values gone from a
 * matrix axis, include entries gone, exclude entries added, or the whole matrix dropped. A matrix that is an
 * expression on either side cannot be compared and is returned under `unmeasured`.
 */
export function matrixLosses(before, after) {
  const losses = [];
  const unmeasured = [];
  const bj = get(before, 'jobs'); const aj = get(after, 'jobs');
  if (!bj || bj.type !== 'map' || !aj || aj.type !== 'map') return { losses, unmeasured };
  for (const [job, bnode] of bj.entries) {
    const anode = aj.entries.get(job);
    if (!anode) continue;
    const bm = get(get(bnode, 'strategy'), 'matrix');
    if (!bm) continue;
    const am = get(get(anode, 'strategy'), 'matrix');
    if (!am) { losses.push(`${job}: matrix removed`); continue; }
    if (isExpr(bm) || isExpr(am) || bm.type !== 'map' || am.type !== 'map') { unmeasured.push(job); continue; }
    const parts = [];
    for (const [axis, bv] of bm.entries) {
      const av = am.entries.get(axis);
      if (isExpr(bv) || isExpr(av)) { unmeasured.push(`${job}.${axis}`); continue; }
      const list = (n) => (!n ? [] : n.type === 'seq' ? n.items.map(plain) : [plain(n)]);
      if (axis === 'exclude') continue;
      const n = multisetMissing(list(bv), list(av));
      if (n) parts.push(`${axis} -${n}`);
    }
    const ex = am.entries.get('exclude');
    if (ex && !isExpr(ex)) {
      const list = (n) => (!n ? [] : n.type === 'seq' ? n.items.map(plain) : [plain(n)]);
      const n = multisetMissing(list(ex), list(bm.entries.get('exclude')));
      if (n) parts.push(`exclude +${n}`);
    }
    if (parts.length) losses.push(`${job}: ${parts.join(', ')}`);
  }
  return { losses, unmeasured };
}

// ── the scan ─────────────────────────────────────────────────────────────────────────────────────
function shallowBoundaries(repo) {
  const s = git(repo, ['rev-parse', '--is-shallow-repository']);
  if (s.status !== 0) throw new CouldNotRun(`git rev-parse --is-shallow-repository failed: ${firstLine(s.stderr)}`);
  if (String(s.stdout).trim() !== 'true') return null;
  const p = git(repo, ['rev-parse', '--git-path', 'shallow']);
  if (p.status !== 0) throw new CouldNotRun(`git rev-parse --git-path shallow failed: ${firstLine(p.stderr)}`);
  let text;
  try { text = readFileSync(resolve(repo, String(p.stdout).trim()), 'utf8'); } catch (e) {
    throw new CouldNotRun(`the repository is shallow but its shallow file is unreadable (${e && e.code ? e.code : e})`);
  }
  return new Set(text.split('\n').map((l) => l.trim()).filter(Boolean));
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const tally = (labels) => { const m = new Map(); for (const l of labels) m.set(l, (m.get(l) || 0) + 1); return m; };

/** Net added labels (added minus removed, per label), as `label +n` parts; empty when nothing net-added. */
function netAdded(addedLabels, removedLabels) {
  const a = tally(addedLabels); const r = tally(removedLabels);
  const parts = [];
  for (const label of [...a.keys()].sort()) {
    const n = a.get(label) - (r.get(label) || 0);
    if (n > 0) parts.push(`${label} +${n}`);
  }
  return addedLabels.length > removedLabels.length ? parts : [];
}

export function scan(repoDir, env = process.env) {
  const repo = resolve(repoDir || '.');
  const depth = positiveInt(env, 'CW_GATE_WEAKENING_DEPTH', DEFAULT_DEPTH);
  const maxBytes = positiveInt(env, 'CW_GATE_WEAKENING_MAX_BYTES', DEFAULT_MAX_BYTES);
  const inside = git(repo, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || String(inside.stdout).trim() !== 'true') throw new CouldNotRun(`not a git repository: ${firstLine(inside.stderr) || repo}`);
  const sym = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = sym.status === 0 && String(sym.stdout).trim() ? String(sym.stdout).trim() : 'HEAD';

  const names = git(repo, ['-c', 'core.quotePath=false', 'log', '-n', String(depth), `--format=${NAME_FORMAT}`,
    '--name-status', '-z', '-M', '--root', '--no-color', '--no-ext-diff', '--diff-merges=off'], { maxBuffer: maxBytes });
  if (names.status === 'ENOBUFS') throw new CouldNotRun(`git log --name-status exceeded CW_GATE_WEAKENING_MAX_BYTES (${maxBytes})`);
  let commits = [];
  if (names.status === 0) commits = parseNameStatus(names.stdout);
  else if (!/does not have any commits yet|bad default revision/i.test(names.stderr)) throw new CouldNotRun(`git log failed: ${firstLine(names.stderr)}`);

  const byRule = Object.fromEntries(RULES.map((r) => [r, 0]));
  const changesExamined = { test: 0, workflow: 0, threshold: 0 };
  const base = { depth, branch, notApplicable: 0, rulesNotApplicable: [] };
  if (!commits.length) {
    return { tool: TOOL, summary: { findings: 0, byRule, filesScanned: 0, commitsScanned: 0, ...base, shallow: false,
      changesExamined, unmeasured: [], unmeasuredDetail: [], void: 'no commits reachable from HEAD' }, findings: [] };
  }

  // fact: a shallow clone's boundary commit reads as a root whose every file is new / its deletions and drops are invisible, so a window that reaches it is unmeasured, never clean (expiry: never, prev: not built)
  const boundaries = shallowBoundaries(repo);
  if (boundaries) {
    const hit = commits.findIndex((c) => boundaries.has(c.sha));
    if (hit >= 0) {
      throw new CouldNotRun(`shallow clone: commit ${commits[hit].sha} (${hit + 1} of the ${depth}-commit window) is a shallow boundary whose parent is not in this clone, so what it removed cannot be read; deepen the clone (git fetch --deepen=${depth} or --unshallow) or lower CW_GATE_WEAKENING_DEPTH`);
    }
  }

  const patch = git(repo, ['-c', 'core.quotePath=false', 'log', '--stdin', '--no-walk=unsorted', `--format=${RECORD}%H`, '-p', '-U0',
    '-M', '--root', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-merges=off', '--', ...PATCH_PATHSPECS],
  { maxBuffer: maxBytes, input: `${commits.map((c) => c.sha).join('\n')}\n` });
  if (patch.status === 'ENOBUFS') throw new CouldNotRun(`git log -p exceeded CW_GATE_WEAKENING_MAX_BYTES (${maxBytes}); raise it or lower CW_GATE_WEAKENING_DEPTH`);
  if (patch.status !== 0) throw new CouldNotRun(`git log -p failed: ${firstLine(patch.stderr)}`);
  const hunks = parsePatch(patch.stdout);

  const found = new Map(); // `${sha}\0${path}\0${rule}` → finding
  const add = (rule, sha, path, part) => {
    const k = `${sha}\0${path}\0${rule}`;
    if (!found.has(k)) found.set(k, { rule, path, sha, sev: RULE_SEV[rule], cwe: RULE_CWE[rule], parts: [] });
    found.get(k).parts.push(part);
  };
  const unmeasuredDetail = [];
  const blobWants = []; // {spec, use}
  const thresholdLosses = [];

  for (const c of commits) {
    const files = hunks.get(c.sha) || new Map();
    const nonTestCode = c.changes.filter((ch) => isCodePath(ch.path) && !isTestPath(ch.path)).length;
    const thrRemoved = []; const thrAdded = [];
    for (const ch of c.changes) {
      const fromPath = ch.from || ch.path;
      const diff = files.get(ch.path) || { added: [], removed: [] };
      // test files
      if (isTestPath(fromPath) || isTestPath(ch.path)) {
        changesExamined.test++;
        if (ch.status === 'D' && isTestPath(ch.path)) { add('test-file-deleted', c.sha, ch.path, 'deleted'); continue; }
        if (ch.status === 'R' && isTestPath(fromPath) && !isTestPath(ch.path)) { add('test-file-deleted', c.sha, fromPath, 'renamed out of the test paths'); continue; }
        if (ch.status === 'A') {
          const focus = diff.added.flatMap((l) => skipMarkers(l, { focusOnly: true }));
          if (focus.length) add('test-skip-added', c.sha, ch.path, `new file with focus markers: ${[...tally(focus)].map(([k, n]) => `${k} +${n}`).join(', ')}`);
          continue;
        }
        if (ch.status !== 'M' && ch.status !== 'R') continue;
        const casesRemoved = sum(diff.removed.map(countTestCases));
        const casesAdded = sum(diff.added.map(countTestCases));
        const skips = netAdded(diff.added.flatMap((l) => skipMarkers(l)), diff.removed.flatMap((l) => skipMarkers(l)));
        if (skips.length) add('test-skip-added', c.sha, ch.path, `skip markers ${skips.join(', ')}`);
        const aRemoved = sum(diff.removed.map(countAssertions));
        const aAdded = sum(diff.added.map(countAssertions));
        const drop = aRemoved > aAdded && nonTestCode > 0 ? { aRemoved, aAdded } : null;
        if (casesRemoved > casesAdded && !ch.path.includes('\n')) blobWants.push({ spec: `${c.sha}:${ch.path}`, use: { kind: 'emptied', sha: c.sha, path: ch.path, drop, nonTestCode } });
        else if (drop) add('assertion-count-drop', c.sha, ch.path, `assertions -${aRemoved - aAdded} (removed ${aRemoved}, added ${aAdded}) while ${nonTestCode} non-test code file(s) changed`);
        continue;
      }
      // workflows
      if (WORKFLOW_PATH.test(ch.path) && (ch.status === 'M' || ch.status === 'R')) {
        changesExamined.workflow++;
        const soft = netAdded(diff.added.flatMap(ciSoftKinds), diff.removed.flatMap(ciSoftKinds));
        if (soft.length) add('ci-continue-on-error', c.sha, ch.path, soft.join(', '));
        const ifs = diff.added.filter(isIfFalse).length - diff.removed.filter(isIfFalse).length;
        if (ifs > 0) add('ci-job-disabled', c.sha, ch.path, `if: false +${ifs}`);
        if (c.parents.length && !ch.path.includes('\n') && !fromPath.includes('\n')) {
          blobWants.push({ spec: `${c.parents[0]}:${fromPath}`, use: { kind: 'matrix-before', sha: c.sha, path: ch.path } });
          blobWants.push({ spec: `${c.sha}:${ch.path}`, use: { kind: 'matrix-after', sha: c.sha, path: ch.path } });
        }
      }
      // thresholds (a workflow file is a threshold file too: a --cov-fail-under on a run line)
      if (isThresholdPath(ch.path) || isThresholdPath(fromPath)) {
        const vals = (lines, p) => lines.flatMap((l) => thresholdValues(p, l));
        const r = vals(diff.removed, fromPath); const a = vals(diff.added, ch.path);
        if (r.length || a.length) changesExamined.threshold++;
        for (const [key, value] of r) thrRemoved.push({ key, value, path: fromPath });
        for (const [key, value] of a) thrAdded.push({ key, value });
      }
    }
    thresholdLosses.push(...pairThresholds(c.sha, thrRemoved, thrAdded));
  }
  for (const t of thresholdLosses) add('threshold-lowered', t.sha, t.path, t.part);

  // blobs: emptied test files and the two sides of each changed workflow
  if (blobWants.length) {
    const specs = blobWants.map((w) => w.spec);
    const b = git(repo, ['cat-file', '--batch'], { input: Buffer.from(`${specs.join('\n')}\n`, 'utf8'), encoding: 'buffer', maxBuffer: maxBytes });
    if (b.status === 'ENOBUFS') throw new CouldNotRun(`git cat-file --batch exceeded CW_GATE_WEAKENING_MAX_BYTES (${maxBytes})`);
    if (b.status !== 0) throw new CouldNotRun(`git cat-file --batch failed: ${firstLine(b.stderr)}`);
    const blobs = parseBatch(Buffer.isBuffer(b.stdout) ? b.stdout : Buffer.from(String(b.stdout)), specs);
    const pairs = new Map();
    for (const w of blobWants) {
      const blob = blobs.get(w.spec);
      const u = w.use;
      if (u.kind === 'emptied') {
        if (blob == null) { unmeasuredDetail.push({ sha: u.sha, path: u.path, rule: 'test-file-deleted', reason: 'the file at this commit could not be read' }); continue; }
        if (blob.length > MAX_BLOB_BYTES) { unmeasuredDetail.push({ sha: u.sha, path: u.path, rule: 'test-file-deleted', reason: `over ${MAX_BLOB_BYTES} bytes` }); continue; }
        const left = sum(blob.toString('utf8').split('\n').map(countTestCases));
        if (left === 0) add('test-file-deleted', u.sha, u.path, 'emptied to zero test cases');
        else if (u.drop) add('assertion-count-drop', u.sha, u.path, `assertions -${u.drop.aRemoved - u.drop.aAdded} (removed ${u.drop.aRemoved}, added ${u.drop.aAdded}) while ${u.nonTestCode} non-test code file(s) changed`);
        continue;
      }
      const k = `${u.sha}\0${u.path}`;
      if (!pairs.has(k)) pairs.set(k, { sha: u.sha, path: u.path });
      pairs.get(k)[u.kind === 'matrix-before' ? 'before' : 'after'] = blob;
    }
    for (const p of pairs.values()) {
      if (p.before == null || p.after == null) { unmeasuredDetail.push({ sha: p.sha, path: p.path, rule: 'ci-job-disabled', reason: 'a side of the workflow could not be read' }); continue; }
      if (p.before.length > MAX_BLOB_BYTES || p.after.length > MAX_BLOB_BYTES) { unmeasuredDetail.push({ sha: p.sha, path: p.path, rule: 'ci-job-disabled', reason: `over ${MAX_BLOB_BYTES} bytes` }); continue; }
      let before; let after;
      try { before = parseYaml(p.before.toString('utf8')); after = parseYaml(p.after.toString('utf8')); } catch (e) {
        unmeasuredDetail.push({ sha: p.sha, path: p.path, rule: 'ci-job-disabled', reason: `matrix not compared: ${firstLine(e && e.message)}` });
        continue;
      }
      const m = matrixLosses(before, after);
      for (const loss of m.losses) add('ci-job-disabled', p.sha, p.path, `matrix ${loss}`);
      if (m.unmeasured.length) unmeasuredDetail.push({ sha: p.sha, path: p.path, rule: 'ci-job-disabled', reason: `matrix is an expression, not compared: ${m.unmeasured.join(', ')}` });
    }
  }

  const findings = [...found.values()].map(({ parts, ...f }) => ({ ...f, detail: parts.join('; ') }));
  findings.sort((x, y) => (x.sha < y.sha ? -1 : x.sha > y.sha ? 1 : x.path < y.path ? -1 : x.path > y.path ? 1 : x.rule < y.rule ? -1 : x.rule > y.rule ? 1 : 0));
  for (const f of findings) byRule[f.rule] += 1;
  unmeasuredDetail.sort((x, y) => (x.sha < y.sha ? -1 : x.sha > y.sha ? 1 : x.path < y.path ? -1 : x.path > y.path ? 1 : x.rule < y.rule ? -1 : 1));
  const unmeasured = [...new Set(unmeasuredDetail.map((u) => u.rule))].sort();
  const summary = {
    findings: findings.length, byRule,
    filesScanned: commits.length, commitsScanned: commits.length, ...base,
    shallow: !!boundaries, changesExamined, unmeasured, unmeasuredDetail,
  };
  return { tool: TOOL, summary, findings };
}

/**
 * Pair a commit's removed threshold values with its added ones, per key, highest with highest. A removed value
 * with no added partner is a threshold deleted; a partner lower than it is a threshold lowered.
 */
export function pairThresholds(sha, removed, added) {
  const out = [];
  const keys = [...new Set(removed.map((r) => r.key))].sort();
  for (const key of keys) {
    const r = removed.filter((x) => x.key === key).sort((a, b) => b.value - a.value);
    const a = added.filter((x) => x.key === key).map((x) => x.value).sort((x, y) => y - x);
    r.forEach((rv, i) => {
      if (i >= a.length) out.push({ sha, path: rv.path, part: `${key} ${rv.value} -> removed` });
      else if (a[i] < rv.value) out.push({ sha, path: rv.path, part: `${key} ${rv.value} -> ${a[i]}` });
    });
  }
  return out;
}

function emit(o) { process.stdout.write(`${JSON.stringify(o, null, 2)}\n`); }

export function main(argv = process.argv, env = process.env) {
  try {
    emit(scan(argv[2] || '.', env));
    return 0;
  } catch (e) {
    if (!(e instanceof CouldNotRun)) throw e;
    emit({ tool: TOOL, summary: { findings: 0, byRule: {}, filesScanned: 0, commitsScanned: 0, notApplicable: 0, couldNotRun: e.reason }, findings: [] });
    process.stderr.write(`${TOOL}: could not run — ${e.reason}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exit(main());
