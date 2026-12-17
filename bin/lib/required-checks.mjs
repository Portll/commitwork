// bin/lib/required-checks.mjs — the status-check names a protected branch requires, the check names
// a repository's workflows can produce, and the required names nothing produces. Pure: the API
// bodies and the workflow texts come in, the comparison goes out; bin/actions-health.mjs does the IO.
//
// A check run's name is the job's `name:` or, when it has none, its job id. A matrix job whose name
// does not mention the matrix gets the combination's values appended in parentheses; a job that
// calls a reusable workflow reports each called job as `<caller> / <called>`. A name that cannot be
// settled without running anything (an expression other than a literal matrix value, a matrix built
// from an expression, a reusable workflow in another repository) is kept as a prefix the job MAY
// produce, and a required name under that prefix is never called an orphan.
import { parseYaml, toPlain } from '../../lib/actions-yaml.mjs';
import { expandMatrix } from '../../lib/actions-workflow.mjs';

/** The GitHub Actions app: a required check pinned to it must come from a workflow. */
export const ACTIONS_APP_ID = 15368;

// Names GitHub produces outside .github/workflows: the code-scanning app ("CodeQL"), CodeQL default
// setup's own dynamic workflow ("Analyze (<language>)"), and Dependabot's dynamic update jobs. A
// required check with no pinned source whose name has one of these shapes, and that no workflow
// here produces, is out of scope, recorded, and never a finding.
const EXTERNAL_NAMES = [
  [/^CodeQL$/, 'the code-scanning app'],
  [/^Analyze \([^)]+\)$/, 'CodeQL default setup'],
  [/^Dependabot\b/i, 'Dependabot'],
  [/^(?:OpenSSF )?Scorecard\b/i, 'OpenSSF Scorecard'],
];
export const externalProducer = (name) => (EXTERNAL_NAMES.find(([re]) => re.test(name)) || [])[1] || null;

/**
 * Required checks from the rulesets endpoint (GET repos/{o}/{r}/rules/branches/{b}, an array of
 * rules) or the classic endpoint (…/protection/required_status_checks, `contexts` and `checks`).
 * Each comes back once as { context, appId } — appId null when any source may satisfy it.
 */
export function requiredFromRules(rules) {
  const out = [];
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || r.type !== 'required_status_checks') continue;
    for (const c of r.parameters?.required_status_checks || []) {
      if (c && typeof c.context === 'string') out.push({ context: c.context, appId: c.integration_id ?? null });
    }
  }
  return out;
}

export function requiredFromClassic(body) {
  if (!body || typeof body !== 'object') return [];
  const out = [];
  for (const c of Array.isArray(body.checks) ? body.checks : []) {
    if (c && typeof c.context === 'string') out.push({ context: c.context, appId: c.app_id ?? null });
  }
  for (const c of Array.isArray(body.contexts) ? body.contexts : []) {
    if (typeof c === 'string' && !out.some((x) => x.context === c)) out.push({ context: c, appId: null });
  }
  return out;
}

// ── producible names ────────────────────────────────────────────────────────────────────────────
const EXPR = /\$\{\{([\s\S]*?)\}\}/g;
const MATRIX_REF = /^\s*matrix((?:\.[A-Za-z_][\w-]*)+)\s*$/;
const scalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const hasExpr = (v) => typeof v === 'string' && v.includes('${{');

function lookup(combo, dotted) {
  let v = combo;
  for (const k of dotted.split('.').slice(1)) {
    if (!v || typeof v !== 'object' || !(k in v)) return { ok: false };
    v = v[k];
  }
  return scalar(v) ? { ok: true, value: v === null ? '' : String(v) } : { ok: false };
}

/** The literal text of a name up to its first expression. */
const prefixOf = (name) => name.slice(0, name.indexOf('${{'));

/** Substitute literal matrix values into a name; null when any expression stays unresolved. */
function substitute(name, combo) {
  let unresolved = false;
  const out = name.replace(EXPR, (all, inner) => {
    const m = MATRIX_REF.exec(inner);
    const r = m && combo ? lookup(combo, `matrix${m[1]}`) : { ok: false };
    if (!r.ok) unresolved = true;
    return r.ok ? r.value : all;
  });
  return unresolved ? null : out;
}

/** Combinations of a literal matrix, or null when the matrix (or any value in it) is an expression. */
function literalCombos(matrix) {
  if (matrix === undefined || matrix === null) return [];
  if (typeof matrix !== 'object' || Array.isArray(matrix)) return null;
  const literal = (v) => (Array.isArray(v) ? v.every(literal) : v && typeof v === 'object' ? Object.values(v).every(literal) : !hasExpr(v));
  if (!literal(matrix)) return null;
  for (const [k, v] of Object.entries(matrix)) if (k !== 'include' && k !== 'exclude' && !Array.isArray(v)) return null;
  return expandMatrix(matrix);
}

const triggers = (on) => (typeof on === 'string' ? [on] : Array.isArray(on) ? on.map(String) : on && typeof on === 'object' ? Object.keys(on) : []);

/**
 * The names a job reports under. Returns { names: string[], wild: [{prefix, why}] }.
 * `expandUses(ref)` returns the called workflow's own result for a local reusable workflow, or null.
 */
function jobNames(id, job, expandUses) {
  const names = [];
  const wild = [];
  const raw = typeof job?.name === 'string' ? job.name : (job?.name != null ? String(job.name) : null);
  const base = raw ?? id;
  const combos = literalCombos(job?.strategy?.matrix);
  let own;
  if (combos === null) {
    // The matrix is built at run time, so neither the values nor (when the name mentions them) the
    // name can be known.
    own = { names: [], wild: [{ prefix: raw && hasExpr(raw) ? prefixOf(raw) : `${base} (`, why: 'its matrix is built from an expression' }] };
  } else if (!combos.length) {
    own = hasExpr(base) ? { names: [], wild: [{ prefix: prefixOf(base), why: 'its name holds an expression' }] } : { names: [base], wild: [] };
  } else {
    own = { names: [], wild: [] };
    const mentions = hasExpr(base) && /matrix\./.test(base);
    for (const c of combos) {
      if (mentions) {
        const n = substitute(base, c);
        if (n === null) own.wild.push({ prefix: prefixOf(base), why: 'its name holds an expression that is not a literal matrix value' });
        else own.names.push(n);
      } else if (hasExpr(base)) {
        own.wild.push({ prefix: prefixOf(base), why: 'its name holds an expression' });
      } else {
        const vals = Object.values(c);
        if (!vals.every(scalar)) own.wild.push({ prefix: `${base} (`, why: 'a matrix value is not a scalar' });
        else own.names.push(`${base} (${vals.map((v) => (v === null ? '' : String(v))).join(', ')})`);
      }
    }
  }
  if (typeof job?.uses !== 'string') return { names: own.names, wild: dedupeWild(own.wild) };

  // A caller job reports nothing itself: each called job reports as `<caller> / <called>`.
  const called = expandUses(job.uses);
  for (const n of own.names) {
    if (!called) { wild.push({ prefix: `${n} / `, why: `it calls ${job.uses}, which cannot be read from this repository` }); continue; }
    for (const cn of called.names) names.push(`${n} / ${cn}`);
    for (const cw of called.wild) wild.push({ prefix: `${n} / ${cw.prefix}`, why: cw.why });
  }
  wild.push(...own.wild);
  return { names, wild: dedupeWild(wild) };
}

function dedupeWild(list) {
  const seen = new Set();
  return list.filter((w) => { const k = `${w.prefix}\u0000${w.why}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Producible check names from workflow files: `files` is [{ path, text }] for every top-level
 * .github/workflows/*.y(a)ml. Returns { names: [{name, path, job}], wild: [{prefix, path, job, why}],
 * errors: [{path, why}] }. A file that does not parse is an error, never an empty producer.
 */
export function producibleNames(files) {
  const docs = new Map();
  const errors = [];
  for (const f of files) {
    let doc;
    try { doc = toPlain(parseYaml(f.text)); } catch (e) { errors.push({ path: f.path, why: e.message }); continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { errors.push({ path: f.path, why: 'top level is not a mapping' }); continue; }
    docs.set(f.path, doc);
  }

  const memo = new Map();
  const expandWorkflow = (path, stack) => {
    if (memo.has(path)) return memo.get(path);
    const doc = docs.get(path);
    if (!doc || stack.includes(path) || stack.length > 4) return null;
    const out = { names: [], wild: [] };
    const jobs = doc.jobs && typeof doc.jobs === 'object' ? doc.jobs : {};
    for (const [id, job] of Object.entries(jobs)) {
      const r = jobNames(id, job, (uses) => {
        const m = /^\.\/(\.github\/workflows\/[^@\s]+\.ya?ml)$/.exec(uses.trim());
        return m ? expandWorkflow(m[1], [...stack, path]) : null;
      });
      for (const n of r.names) out.names.push({ name: n, job: id });
      for (const w of r.wild) out.wild.push({ ...w, job: id });
    }
    const flat = { names: out.names.map((x) => x.name), wild: out.wild.map(({ prefix, why }) => ({ prefix, why })), detail: out };
    memo.set(path, flat);
    return flat;
  };

  const names = [];
  const wild = [];
  for (const [path, doc] of [...docs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    // A workflow triggered only by workflow_call reports nothing on its own; its callers report it.
    const t = triggers(doc.on);
    if (t.length && t.every((x) => x === 'workflow_call')) continue;
    const r = expandWorkflow(path, []);
    if (!r) continue;
    for (const n of r.detail.names) names.push({ name: n.name, path, job: n.job });
    for (const w of r.detail.wild) wild.push({ prefix: w.prefix, path, job: w.job, why: w.why });
  }
  return { names, wild, errors };
}

/**
 * Compare. `required` is [{ context, appId, source }]; `produced` is producibleNames()'s result;
 * `headProducers` maps a check name to the app slugs that reported it on the branch tip (or null
 * when that was not read). Returns { orphans, produced, notApplicable, external, coveredByWild }.
 */
export function compareRequired(required, produced, headProducers = null) {
  const have = new Set(produced.names.map((n) => n.name));
  const res = { orphans: [], produced: [], notApplicable: [], external: [], coveredByWild: [] };
  for (const r of required) {
    if (r.appId !== null && r.appId !== undefined && Number(r.appId) !== ACTIONS_APP_ID) {
      res.notApplicable.push({ check: r.context, appId: r.appId, why: `pinned to app ${r.appId}, not GitHub Actions` });
      continue;
    }
    if (have.has(r.context)) { res.produced.push(r.context); continue; }
    const pinned = r.appId !== null && r.appId !== undefined;
    if (!pinned) {
      const apps = headProducers ? (headProducers.get(r.context) || []) : [];
      const other = apps.find((a) => a !== 'github-actions');
      if (other) { res.notApplicable.push({ check: r.context, appId: null, why: `reported on the branch tip by ${other}, not by a workflow` }); continue; }
      const ext = externalProducer(r.context);
      if (ext) { res.external.push({ check: r.context, producer: ext }); continue; }
    }
    const w = produced.wild.find((x) => r.context.startsWith(x.prefix));
    if (w) { res.coveredByWild.push({ check: r.context, path: w.path, job: w.job, prefix: w.prefix, why: w.why }); continue; }
    res.orphans.push(r);
  }
  return res;
}
