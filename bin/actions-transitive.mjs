#!/usr/bin/env node
// actions-transitive.mjs — the actions a repository's actions use. actions-gaps and the CodeQL
// actions lane read the repository's own workflows and action.yml files; neither opens the
// action.yml of a third-party action, so a composite action pinned by SHA that itself calls
// `other/action@v1` was invisible: the outer pin is immutable, the inner tag is not.
//
// Collects every `uses: owner/repo[/path]@ref` from .github/workflows/*.yml and the tree's own
// action.yml files, fetches each action's action.yml (or action.yaml) at that ref through
// `gh api repos/{o}/{r}/contents/{path}/action.yml?ref={sha}`, and walks composite actions to
// CW_ACTIONS_TRANSITIVE_DEPTH (default 3). Rules, each reported with its chain from the
// top-level reference down: transitive-unpinned-uses (high, CWE-829), transitive-docker-unpinned
// (high, CWE-829), transitive-node-eol (low, CWE-1104), transitive-depth-exceeded (low).
// A branch that could not be fetched is unmeasured with its reason; nothing fetched is a void.
//   node bin/actions-transitive.mjs [rootDir]   exit 0 ran · 2 could not run (or fetched nothing)
//   env, read at call time: CW_ACTIONS_TRANSITIVE_ROOT (overrides rootDir), CW_ACTIONS_TRANSITIVE_DEPTH,
//   CW_ACTIONS_TRANSITIVE_CACHE (cache dir, default ~/.commitwork/cache/actions-transitive; `off`
//   disables), CW_ACTIONS_TRANSITIVE_OFFLINE (`1`: never run gh, answer from the cache),
//   CW_GH_BIN (the gh to run; a .mjs runs with this node). Auth is gh's own.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMainModule } from '../lib/is-main.mjs';
import { parseYaml, WORKFLOWS_DIR } from './actions-gaps.mjs';
import { repoDirExcluder } from './scan-exclusions.mjs';
import { writeAtomic } from '../monitor/lockfile.mjs';

export const RULE_CWE = Object.freeze({
  'transitive-unpinned-uses': 'CWE-829',
  'transitive-docker-unpinned': 'CWE-829',
  'transitive-node-eol': 'CWE-1104',
  'transitive-depth-exceeded': 'CWE-1104',
});

export const RULE_SEV = Object.freeze({
  'transitive-unpinned-uses': 'high',
  'transitive-docker-unpinned': 'high',
  'transitive-node-eol': 'low',
  'transitive-depth-exceeded': 'low',
});

export const EOL_NODE = new Set(['node12', 'node16']);
const MAX_TEXT_BYTES = 1024 * 1024;
const ACTION_FILES = ['action.yml', 'action.yaml'];
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const get = (node, key) => (node && node.type === 'map' ? node.entries.get(key) : undefined);
const str = (node) => (node && node.type === 'scalar' ? String(node.value).trim() : '');

// ── configuration, read at call time ─────────────────────────────────────────────────────────────
export function maxDepth(env = process.env) {
  const n = Number(env.CW_ACTIONS_TRANSITIVE_DEPTH);
  return Number.isInteger(n) && n >= 1 ? n : 3;
}

/** The cache directory, or null when CW_ACTIONS_TRANSITIVE_CACHE=off. */
export function cacheDir(env = process.env) {
  const v = env.CW_ACTIONS_TRANSITIVE_CACHE;
  if (v === 'off' || v === '0') return null;
  return v ? resolve(v) : join(homedir(), '.commitwork', 'cache', 'actions-transitive');
}

export const isFullSha = (ref) => /^[0-9a-f]{40}$/i.test(String(ref));
export const isDigestPinned = (image) => /@sha256:[0-9a-f]{64}$/i.test(String(image));

/**
 * What a `uses:` value names: { kind: 'remote', owner, repo, path, ref } for owner/repo[/path]@ref,
 * { kind: 'docker', image } for docker://, { kind: 'local' } for ./ paths, { kind: 'reusable-workflow' }
 * for a remote workflow file, { kind: 'dynamic' } for an expression, { kind: 'unknown' } otherwise.
 */
export function parseUses(value) {
  const v = String(value || '').trim();
  if (!v) return { kind: 'unknown', value: v };
  if (/\$\{\{/.test(v)) return { kind: 'dynamic', value: v };
  if (v.startsWith('./') || v.startsWith('../') || v === '.') return { kind: 'local', value: v };
  if (v.startsWith('docker://')) return { kind: 'docker', value: v, image: v.slice('docker://'.length) };
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)((?:\/[^@\s]+)?)@(\S+)$/.exec(v);
  if (!m) return { kind: 'unknown', value: v };
  const path = m[3].replace(/^\/+|\/+$/g, '');
  if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)) return { kind: 'reusable-workflow', value: v };
  return { kind: 'remote', value: v, owner: m[1], repo: m[2], path, ref: m[4] };
}

/** The `uses:` values a parsed document states: workflow job steps and job-level calls, or a composite action's steps. */
export function usesOf(doc) {
  const out = [];
  const fromSteps = (steps) => {
    if (!steps || steps.type !== 'seq') return;
    for (const s of steps.items) { const u = str(get(s, 'uses')); if (u) out.push(u); }
  };
  const jobs = get(doc, 'jobs');
  if (jobs && jobs.type === 'map') {
    for (const job of jobs.entries.values()) {
      const u = str(get(job, 'uses'));
      if (u) out.push(u);
      fromSteps(get(job, 'steps'));
    }
  }
  fromSteps(get(get(doc, 'runs'), 'steps'));
  return out;
}

// ── gh ───────────────────────────────────────────────────────────────────────────────────────────
const plan = (bin, args) => (/\.(mjs|cjs|js)$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args]);

/** Why a failed gh call failed, as a closed kind: not-found is per branch, the rest say the API is out of reach. */
export function classifyGhFailure(stderr) {
  const s = String(stderr || '');
  if (/HTTP 404|Not Found/i.test(s)) return 'not-found';
  if (/rate limit|HTTP 429/i.test(s)) return 'rate-limited';
  if (/HTTP 403|Forbidden|Resource not accessible/i.test(s)) return 'forbidden';
  if (/HTTP 401|Bad credentials|gh auth login|not logged in|authentication/i.test(s)) return 'no-token';
  if (/dial tcp|could not resolve|no such host|connection refused|network is unreachable|timeout|i\/o timeout|EAI_AGAIN|ENOTFOUND|ECONNRESET/i.test(s)) return 'network';
  return 'error';
}

/** Run `gh api <path>` through CW_GH_BIN. -> { ok: true, json } | { ok: false, kind, reason } */
export function ghApi(apiPath, env = process.env) {
  const [file, argv] = plan(env.CW_GH_BIN || 'gh', ['api', apiPath]);
  const r = spawnSync(file, argv, { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    if (r.error.code === 'ENOENT') return { ok: false, kind: 'no-gh', reason: 'gh is not on PATH' };
    return { ok: false, kind: r.error.code === 'ETIMEDOUT' ? 'network' : 'error', reason: `gh could not be run (${r.error.code || r.error.message})` };
  }
  if (r.status !== 0) {
    const last = String(r.stderr || '').trim().split('\n').pop().slice(0, 200);
    return { ok: false, kind: classifyGhFailure(r.stderr), reason: last || `gh exited ${r.status}` };
  }
  try { return { ok: true, json: JSON.parse(r.stdout) }; } catch { return { ok: false, kind: 'error', reason: 'gh returned something that is not JSON' }; }
}

// A failure that says the API itself is out of reach holds for every later call, so the walk asks once.
const STICKY = new Set(['no-gh', 'no-token', 'rate-limited', 'network']);

// ── cache ────────────────────────────────────────────────────────────────────────────────────────
const enc = (s) => encodeURIComponent(s);
const refCachePath = (dir, o, r, ref) => join(dir, 'refs', enc(o), enc(r), `${enc(ref)}.json`);
const actionCachePath = (dir, o, r, path, sha) => join(dir, 'actions', enc(o), enc(r), `${enc(path || '_root')}@${sha}.json`);

function cacheRead(path) {
  if (!path) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function cacheWrite(path, value, log) {
  if (!path) return;
  try { writeAtomic(path, `${JSON.stringify(value)}\n`, { mkdir: true }); } catch (e) { log(`cache not written (${e.code || e.message})`); }
}

// ── in-repo collection ───────────────────────────────────────────────────────────────────────────
function readText(abs) {
  const st = statSync(abs);
  if (!st.isFile()) return null;
  if (st.size > MAX_TEXT_BYTES) throw Object.assign(new Error('over 1 MiB'), { code: 'EFBIG' });
  return readFileSync(abs, 'utf8');
}

/** The tree's own action.yml / action.yaml files, root-relative, sorted; nested checkouts and the shared exclusions skipped. */
export function findActionFiles(root) {
  const skip = repoDirExcluder(root);
  const out = [];
  const walk = (rel) => {
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
      throw e;
    }
    for (const e of entries.sort((a, b) => cmp(a.name, b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!skip(r)) walk(r); } else if (e.isFile() && ACTION_FILES.includes(e.name)) out.push(r);
    }
  };
  walk('');
  return out;
}

function collect(root) {
  const files = [];
  const unparseable = [];
  const unreadable = [];
  let workflowsDir = true;
  let names = [];
  try { names = readdirSync(join(root, WORKFLOWS_DIR)); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    workflowsDir = false;
  }
  const workflowFiles = names.filter((n) => /\.ya?ml$/i.test(n)).sort().map((n) => `${WORKFLOWS_DIR}/${n}`);
  const actionFiles = findActionFiles(root);
  const refs = [];
  let workflowsRead = 0;
  let actionFilesRead = 0;
  for (const rel of [...workflowFiles, ...actionFiles]) {
    let text;
    try { text = readText(join(root, ...rel.split('/'))); } catch (e) { unreadable.push({ path: rel, code: e.code || 'EUNKNOWN' }); continue; }
    if (text == null) continue;
    let doc;
    try { doc = parseYaml(text); } catch (e) { unparseable.push({ path: rel, why: e.message }); continue; }
    if (doc.type !== 'map') { unparseable.push({ path: rel, why: 'top level is not a mapping' }); continue; }
    if (rel.startsWith(`${WORKFLOWS_DIR}/`)) workflowsRead++; else actionFilesRead++;
    files.push(rel);
    for (const u of new Set(usesOf(doc))) refs.push({ path: rel, uses: u });
  }
  return { workflowsDir, workflowFiles, actionFiles, workflowsRead, actionFilesRead, files, refs, unparseable, unreadable };
}

// ── the walk ─────────────────────────────────────────────────────────────────────────────────────
/**
 * Scan one target root. `gh` is the API seam: (apiPath) -> { ok, json } | { ok: false, kind, reason }.
 * The output is byte-stable for the same tree and the same answers, whether they came from the API or the cache.
 */
export function scanActionsTransitive(root, { env = process.env, gh = (p) => ghApi(p, env), log = () => {} } = {}) {
  const depthCap = maxDepth(env);
  const dir = cacheDir(env);
  const offline = env.CW_ACTIONS_TRANSITIVE_OFFLINE === '1';
  const c = collect(root);

  let stuck = null;
  const api = (path) => {
    if (offline) return { ok: false, kind: 'offline', reason: 'offline (CW_ACTIONS_TRANSITIVE_OFFLINE=1)' };
    if (stuck) return stuck;
    const r = gh(path);
    if (!r.ok && STICKY.has(r.kind)) stuck = r;
    return r;
  };

  // ref -> sha. A full SHA is its own key; anything else is resolved through the API, or the cache when the API is out of reach.
  const refMemo = new Map();
  let staleRefs = 0;
  const resolveRef = (o, r, ref) => {
    if (isFullSha(ref)) return { sha: ref.toLowerCase() };
    const k = `${o}/${r}@${ref}`;
    if (refMemo.has(k)) return refMemo.get(k);
    const cpath = dir ? refCachePath(dir, o, r, ref) : null;
    const res = api(`repos/${o}/${r}/commits/${enc(ref)}`);
    let out;
    if (res.ok && res.json && isFullSha(res.json.sha)) {
      out = { sha: res.json.sha.toLowerCase() };
      cacheWrite(cpath, { ref, sha: out.sha }, log);
    } else if (res.ok) {
      out = { error: `${o}/${r}@${ref}: the commits API returned no SHA` };
    } else if (res.kind === 'not-found') {
      out = { error: `${o}/${r}@${ref}: no such ref (HTTP 404)` };
    } else {
      const hit = cacheRead(cpath);
      if (hit && isFullSha(hit.sha)) { out = { sha: hit.sha.toLowerCase(), stale: true }; staleRefs++; }
      else out = { error: `${o}/${r}@${ref}: ${res.reason}${dir ? ', and not in the cache' : ''}` };
    }
    refMemo.set(k, out);
    return out;
  };

  // owner/repo/path@sha -> { file, text } | { error }. Content at a SHA does not change, so a cached copy is read first.
  const actionMemo = new Map();
  const loadAction = (o, r, path, sha) => {
    const k = `${o}/${r}/${path}@${sha}`;
    if (actionMemo.has(k)) return actionMemo.get(k);
    const cpath = dir ? actionCachePath(dir, o, r, path, sha) : null;
    const hit = cacheRead(cpath);
    let out;
    if (hit && typeof hit.text === 'string' && ACTION_FILES.includes(hit.file)) out = { file: hit.file, text: hit.text };
    else {
      const prefix = path ? `${path.split('/').map(enc).join('/')}/` : '';
      const failures = [];
      for (const f of ACTION_FILES) {
        const res = api(`repos/${o}/${r}/contents/${prefix}${f}?ref=${sha}`);
        if (res.ok) {
          const j = res.json;
          if (!j || Array.isArray(j) || j.encoding !== 'base64' || typeof j.content !== 'string') { failures.push({ kind: 'error', reason: `${f} came back without base64 content` }); break; }
          out = { file: f, text: Buffer.from(j.content, 'base64').toString('utf8') };
          cacheWrite(cpath, { file: f, text: out.text }, log);
          break;
        }
        failures.push(res);
        if (res.kind !== 'not-found') break;
      }
      if (!out) {
        const where = `${o}/${r}${path ? `/${path}` : ''}@${sha.slice(0, 12)}`;
        out = { error: failures.every((x) => x.kind === 'not-found')
          ? `${where}: neither action.yml nor action.yaml exists there (HTTP 404)`
          : `${where}: ${failures[failures.length - 1].reason}${dir ? ', and not in the cache' : ''}` };
      }
    }
    actionMemo.set(k, out);
    return out;
  };

  const findings = new Map();
  const unmeasured = new Map();
  const walked = new Map();
  const counts = { localInComposite: 0, reusableWorkflowsNotWalked: 0, dynamicNotWalked: 0, dockerfileImages: 0, unrecognisedUses: 0 };
  const fetched = new Set();

  const add = (rule, path, chain, topLevelSha, detail) => {
    const key = `${rule}\u0000${path}\u0000${chain.join('\u0000')}`;
    if (!findings.has(key)) findings.set(key, { rule, path, sev: RULE_SEV[rule], cwe: RULE_CWE[rule], chain: [...chain], topLevelSha, detail });
  };
  const miss = (path, chain, reason) => {
    const key = `${path}\u0000${chain.join('\u0000')}`;
    if (!unmeasured.has(key)) unmeasured.set(key, { path, chain: [...chain], reason });
  };

  const walk = (path, ref, chain, depth, topLevelSha) => {
    const rs = resolveRef(ref.owner, ref.repo, ref.ref);
    if (rs.error) { miss(path, chain, rs.error); return; }
    const got = loadAction(ref.owner, ref.repo, ref.path, rs.sha);
    if (got.error) { miss(path, chain, got.error); return; }
    const key = `${ref.owner}/${ref.repo}${ref.path ? `/${ref.path}` : ''}@${rs.sha}`;
    let doc;
    try { doc = parseYaml(got.text); } catch (e) { miss(path, chain, `${key}: ${got.file} is unparseable (${e.message})`); return; }
    if (doc.type !== 'map') { miss(path, chain, `${key}: ${got.file} top level is not a mapping`); return; }
    fetched.add(key);
    const runs = get(doc, 'runs');
    const using = str(get(runs, 'using')).toLowerCase();
    const image = str(get(runs, 'image'));
    const kind = using === 'composite' ? 'composite' : using === 'docker' ? 'docker' : /^node\d+$/.test(using) ? 'javascript' : 'unknown';
    if (!walked.has(key)) {
      walked.set(key, { action: `${ref.owner}/${ref.repo}${ref.path ? `/${ref.path}` : ''}`, sha: rs.sha, file: got.file, kind, using: using || null,
        ...(kind === 'docker' ? { image: image || null } : {}) });
    }
    const here = chain[chain.length - 1];
    if (EOL_NODE.has(using)) {
      add('transitive-node-eol', path, chain, topLevelSha, `${here} runs on ${using}, a Node.js line past end of life; the runner forces it onto a newer Node or refuses it`);
    }
    if (kind === 'docker') {
      if (image.startsWith('docker://')) {
        if (!isDigestPinned(image)) add('transitive-docker-unpinned', path, chain, topLevelSha, `${here} runs the image ${image.slice(9)}, a tag its publisher can repoint; pin it by @sha256 digest`);
      } else counts.dockerfileImages++;
    }
    if (kind !== 'composite') return;
    const nested = usesOf(doc);
    const deeper = [];
    for (const u of nested) {
      const n = parseUses(u);
      const next = [...chain, u];
      if (n.kind === 'docker') {
        if (!isDigestPinned(n.image)) add('transitive-docker-unpinned', path, next, topLevelSha, `${here} runs the image ${n.image} in a step, a tag its publisher can repoint; pin it by @sha256 digest`);
      } else if (n.kind === 'remote') {
        if (!isFullSha(n.ref)) {
          add('transitive-unpinned-uses', path, next, topLevelSha,
            `${here} calls ${u}, pinned to ${n.ref} rather than a 40-character commit SHA, so its owner can repoint what runs${topLevelSha ? ' even though the top-level reference is SHA-pinned' : ''}`);
        }
        deeper.push({ u, n, next });
      } else if (n.kind === 'local') counts.localInComposite++;
      else if (n.kind === 'reusable-workflow') counts.reusableWorkflowsNotWalked++;
      else if (n.kind === 'dynamic') counts.dynamicNotWalked++;
      else counts.unrecognisedUses++;
    }
    if (!deeper.length) return;
    if (depth >= depthCap) {
      add('transitive-depth-exceeded', path, chain, topLevelSha,
        `the walk stopped at depth ${depthCap} (CW_ACTIONS_TRANSITIVE_DEPTH) with ${deeper.length} nested uses of ${here} not followed; their pins are judged, what they call is not`);
      return;
    }
    for (const d of deeper) walk(path, d.n, d.next, depth + 1, topLevelSha);
  };

  let topLevelRefs = 0;
  let topLevelShaPinned = 0;
  const seenTop = new Set();
  for (const { path, uses } of c.refs) {
    const n = parseUses(uses);
    if (n.kind !== 'remote') {
      if (n.kind === 'reusable-workflow') counts.reusableWorkflowsNotWalked++;
      else if (n.kind === 'dynamic') counts.dynamicNotWalked++;
      continue;
    }
    topLevelRefs++;
    const sha = isFullSha(n.ref);
    if (sha && !seenTop.has(uses)) topLevelShaPinned++;
    seenTop.add(uses);
    walk(path, n, [uses], 1, sha);
  }

  const out = [...findings.values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.rule, b.rule) || cmp(a.chain.join(' > '), b.chain.join(' > ')));
  const byRule = {};
  for (const f of out) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const unmeasuredBranches = [...unmeasured.values()].sort((a, b) => cmp(a.path, b.path) || cmp(a.chain.join(' > '), b.chain.join(' > ')));
  const summary = {
    findings: out.length,
    byRule,
    filesScanned: fetched.size,
    maxDepth: depthCap,
    workflowsDir: c.workflowsDir,
    workflowFiles: c.workflowsRead,
    actionFiles: c.actionFilesRead,
    topLevelRefs,
    topLevelDistinct: seenTop.size,
    topLevelShaPinned,
    actionsWalked: walked.size,
    actions: [...walked.values()].sort((a, b) => cmp(a.action, b.action) || cmp(a.sha, b.sha)),
    localInComposite: counts.localInComposite,
    reusableWorkflowsNotWalked: counts.reusableWorkflowsNotWalked,
    dynamicNotWalked: counts.dynamicNotWalked,
    dockerfileImages: counts.dockerfileImages,
    unrecognisedUses: counts.unrecognisedUses,
    staleRefs,
    unmeasured: unmeasuredBranches.length,
    unmeasuredBranches,
    unparseable: c.unparseable.length,
    unparseableFiles: c.unparseable.sort((a, b) => cmp(a.path, b.path)),
    unreadable: c.unreadable.length,
    unreadableFiles: c.unreadable.sort((a, b) => cmp(a.path, b.path)),
    void: false,
  };
  const partialReasons = [];
  if (unmeasuredBranches.length) partialReasons.push(`${unmeasuredBranches.length} branch(es) of the walk unmeasured`);
  if (staleRefs) partialReasons.push(`${staleRefs} tag(s) resolved from the cache because the API was out of reach`);
  if (c.unparseable.length) partialReasons.push(`${c.unparseable.length} in-repo file(s) unparseable`);
  if (c.unreadable.length) partialReasons.push(`${c.unreadable.length} in-repo file(s) unreadable`);

  if (!c.files.length && !c.unparseable.length && !c.unreadable.length) {
    summary.void = true;
    summary.voidReason = !c.workflowsDir && !c.actionFiles.length
      ? 'no .github/workflows directory and no action.yml in this tree — a stated void, not a clean tree'
      : 'no readable workflow or action file — a stated void, not a clean tree';
  } else if (!topLevelRefs && !c.unparseable.length && !c.unreadable.length) {
    summary.applicable = false;
    summary.notApplicableReason = 'no workflow or action file names a third-party action (owner/repo@ref) — nothing transitive to walk';
  } else if (!fetched.size) {
    summary.void = true;
    const first = unmeasuredBranches[0];
    summary.voidReason = topLevelRefs
      ? `none of the ${seenTop.size} referenced action(s) could be fetched${first ? ` (${first.reason})` : ''} — unmeasured, not a clean result`
      : 'the workflow or action files could not be read — unmeasured, not a clean result';
  }
  if (partialReasons.length && !summary.void) { summary.partial = true; summary.partialReasons = partialReasons; }
  return { tool: 'actions-transitive', summary, findings: out };
}

function main() {
  const root = resolve(process.env.CW_ACTIONS_TRANSITIVE_ROOT || process.argv[2] || '.');
  let st;
  try { st = statSync(root); } catch (e) { process.stderr.write(`actions-transitive: cannot read ${root}: ${e.code || e.message}\n`); process.exit(2); }
  if (!st.isDirectory()) { process.stderr.write(`actions-transitive: ${root} is not a directory\n`); process.exit(2); }
  let out;
  try {
    out = scanActionsTransitive(root, { log: (m) => process.stderr.write(`actions-transitive: ${m}\n`) });
  } catch (e) { process.stderr.write(`actions-transitive: ${e.code || ''} ${e.message}\n`); process.exit(2); }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  // A void because nothing could be fetched is a lane that did not measure; a void because the tree holds no workflows ran.
  process.exit(out.summary.void && /could be fetched/.test(out.summary.voidReason) ? 2 : 0);
}

if (isMainModule(import.meta.url)) main();
