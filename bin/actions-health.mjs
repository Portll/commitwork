#!/usr/bin/env node
// bin/actions-health.mjs — whether a repository's GitHub Actions results can be believed, and
// what they cost.
//
// Every signal here is in the Actions API already: an account that refuses to start jobs, a
// workflow red on every push, billed minutes spent on failing jobs. A red run in a repository
// nobody opens is not a signal. Beside them, required-check-orphan: a status check a protected
// branch requires that no workflow in .github/workflows can produce. Such a check never reports, so
// it blocks every merge, or, once the requirement is dropped to unblock work, the gate is gone.
//
// usage: actions-health.mjs [repoDir]
//   env, read at call time: CW_ACTIONS_HEALTH_RUNS (runs read, default 30), CW_ACTIONS_HEALTH_JOB_RUNS
//   (newest runs whose jobs are read, default 10), CW_ACTIONS_HEALTH_STREAK (red streak that is a
//   finding, default 3), CW_ACTIONS_HEALTH_BRANCHES (comma-separated branches whose required checks
//   are read, default the default branch). Auth is gh's own.
// Output: a rule-counts report on stdout. Exit 0 ran · 2 could not run. A rule that could not
// measure while the others did is named in summary.unmeasured with its reason, never counted clean.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { scannedGit } from './lib/git-env.mjs';
import { requiredFromRules, requiredFromClassic, producibleNames, compareRequired } from './lib/required-checks.mjs';
import { isMainModule } from '../lib/is-main.mjs';

const RED = new Set(['failure', 'startup_failure', 'timed_out']);
const GREEN = new Set(['success']);
const OS_WEIGHT = { linux: 1, windows: 2, macos: 10 };
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);

/** owner/repo for a github.com remote URL, or null. */
export function githubSlug(url) {
  const m = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A job that never got a runner is a job Actions refused to start; it is also not billed. */
export const neverStarted = (job) => !job.runner_name && !(job.steps || []).length;

export function jobOs(job) {
  const l = (job.labels || []).map((x) => String(x).toLowerCase());
  if (l.includes('self-hosted')) return 'self-hosted';
  if (l.some((x) => x.includes('windows'))) return 'windows';
  if (l.some((x) => x.includes('macos'))) return 'macos';
  return 'linux';
}

/** Billed weighted minutes: each job rounded up to a minute, weighted by runner OS; public repositories and self-hosted runners are free. */
export function jobWeightedMinutes(job, isPrivate) {
  if (!isPrivate || neverStarted(job) || !job.started_at || !job.completed_at) return 0;
  const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
  const w = OS_WEIGHT[jobOs(job)] || 0;
  return ms > 0 ? Math.ceil(ms / 60000) * w : 0;
}

/** Consecutive red runs, newest first, ignoring cancelled, skipped and in-progress runs. */
export function redStreak(runsNewestFirst) {
  let length = 0;
  let since = null;
  for (const r of runsNewestFirst) {
    if (GREEN.has(r.conclusion)) break;
    if (!RED.has(r.conclusion)) continue;
    length++;
    since = r.created_at;
  }
  return { length, since };
}

/** The report, from already-fetched API objects. Pure. */
export function assess({ repo, runs, jobsByRun }, { streakMin = 3 } = {}) {
  const summary = { findings: 0, byRule: {}, filesScanned: 0, void: false, private: !!repo.private, defaultBranch: repo.default_branch };
  const out = { tool: 'actions-health', summary, findings: [] };
  const add = (f) => { out.findings.push(f); summary.byRule[f.rule] = (summary.byRule[f.rule] || 0) + 1; summary.findings++; };
  if (!runs.length) return { ...out, summary: { ...summary, void: true, voidReason: 'Actions holds no runs for this repository — nothing to believe or disbelieve, which is not a clean result' } };

  const byWorkflow = new Map();
  for (const r of runs) {
    const key = r.path || r.name || `workflow ${r.workflow_id}`;
    if (!byWorkflow.has(key)) byWorkflow.set(key, { name: r.name, runs: [] });
    byWorkflow.get(key).runs.push(r);
  }
  summary.filesScanned = byWorkflow.size;
  summary.runsSampled = runs.length;
  summary.workflows = [];
  for (const [path, w] of [...byWorkflow].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const onDefault = w.runs.filter((r) => r.head_branch === repo.default_branch && r.event !== 'pull_request')
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const s = redStreak(onDefault);
    summary.workflows.push({ path, name: w.name, runs: w.runs.length, redStreak: s.length });
    if (s.length >= streakMin) {
      add({ rule: 'ci-red-streak', path, sev: 'med',
        detail: `the last ${s.length} ${repo.default_branch} runs of ${w.name || path} failed, the first of them on ${String(s.since).slice(0, 10)}; a workflow that always fails tells nobody anything` });
    }
  }

  const jobs = Object.values(jobsByRun).flat();
  const refused = jobs.filter(neverStarted).length;
  summary.jobsSampled = jobs.length;
  summary.jobsNeverStarted = refused;
  summary.weightedMinutesSampled = jobs.reduce((s, j) => s + jobWeightedMinutes(j, repo.private), 0);
  summary.weightedMinutesOnFailures = jobs.filter((j) => j.conclusion === 'failure').reduce((s, j) => s + jobWeightedMinutes(j, repo.private), 0);
  if (jobs.length >= 3 && refused / jobs.length >= 0.5) {
    add({ rule: 'ci-never-started', path: '.github/workflows', sev: 'high',
      detail: `${refused} of ${jobs.length} jobs in the newest ${Object.keys(jobsByRun).length} runs never got a runner: Actions refused to start them (budget, billing or policy), so those runs report nothing` });
  }
  return out;
}

/** One `gh api` call as data: { ok, status (HTTP, or null), message, body }. Never throws. */
export function ghApi(path) {
  const r = spawnSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error && r.error.code === 'ENOENT') return { ok: false, status: null, message: 'gh is not on PATH', body: null };
  let body = null;
  try { body = JSON.parse(r.stdout || 'null'); } catch { /* an error page or nothing */ }
  if (r.status === 0) return { ok: true, status: 200, message: '', body };
  const stderr = String(r.stderr || '').trim();
  const http = /\(HTTP (\d{3})\)/.exec(stderr);
  const status = http ? Number(http[1]) : (body && Number(body.status)) || null;
  const message = (body && body.message) || stderr.split('\n').pop().slice(0, 200) || `exit ${r.status}`;
  return { ok: false, status, message: String(message), body };
}

const WORKFLOWS_DIR = '.github/workflows';
const MAX_WORKFLOW_BYTES = 1024 * 1024;

/** Top-level workflow files as [{path, text}], plus the ones that could not be read. ENOENT is "none". */
export function readWorkflowFiles(repoDir) {
  const dir = join(repoDir, WORKFLOWS_DIR);
  let names;
  try { names = readdirSync(dir); } catch (e) {
    if (e.code === 'ENOENT') return { files: [], errors: [] };
    return { files: [], errors: [{ path: WORKFLOWS_DIR, why: e.code || e.message }] };
  }
  const files = [];
  const errors = [];
  for (const name of names.filter((n) => /\.ya?ml$/i.test(n)).sort()) {
    const path = `${WORKFLOWS_DIR}/${name}`;
    try {
      const st = statSync(join(dir, name));
      if (!st.isFile()) continue;
      if (st.size > MAX_WORKFLOW_BYTES) { errors.push({ path, why: 'over 1 MiB' }); continue; }
      files.push({ path, text: readFileSync(join(dir, name), 'utf8') });
    } catch (e) { errors.push({ path, why: e.code || e.message }); }
  }
  return { files, errors };
}

const RULE_ORPHAN = 'required-check-orphan';
const placeOf = (branch, check) => `branch-protection/${branch}:${check}`;

/**
 * required-check-orphan, from the API and the working tree. `api(path)` is ghApi's shape. Returns
 * { findings, summary } on a measurement, or { unmeasured: reason, summary } when no required-check
 * source could be read or the workflows could not all be read.
 */
export function requiredCheckOrphans({ slug, branches, repoDir, api }) {
  const summary = { branches: [] };
  const wf = readWorkflowFiles(repoDir);
  const produced = producibleNames(wf.files);
  const workflowErrors = [...wf.errors, ...produced.errors];
  summary.producibleNames = produced.names.length;
  if (produced.wild.length) summary.unresolvedJobs = produced.wild.map(({ path, job, prefix, why }) => ({ path, job, prefix, why }));
  if (workflowErrors.length) {
    summary.workflowErrors = workflowErrors;
    return { summary, unmeasured: `${workflowErrors.length} workflow file(s) could not be read or parsed (${workflowErrors.map((e) => e.path).join(', ')}); any of them could produce a required check, so no required check can be called an orphan` };
  }

  const findings = [];
  const unread = [];
  for (const branch of branches) {
    const b = encodeURIComponent(branch);
    const row = { branch, sources: [] };
    const required = new Map();
    const take = (list, source) => {
      for (const c of list) {
        const prev = required.get(c.context);
        if (!prev) required.set(c.context, { ...c, source });
        else {
          if (!prev.source.includes(source)) prev.source = `${prev.source}+${source}`;
          // Pinned to Actions in either place is pinned to Actions.
          if (prev.appId === null || prev.appId === undefined) prev.appId = c.appId;
        }
      }
    };
    let readOne = false;
    const rs = api(`repos/${slug}/rules/branches/${b}`);
    if (rs.ok) { readOne = true; take(requiredFromRules(rs.body), 'ruleset'); row.sources.push({ endpoint: 'rules/branches', state: 'read' }); }
    else row.sources.push({ endpoint: 'rules/branches', state: 'unreadable', status: rs.status, reason: rs.message });
    const cl = api(`repos/${slug}/branches/${b}/protection/required_status_checks`);
    if (cl.ok) { readOne = true; take(requiredFromClassic(cl.body), 'classic'); row.sources.push({ endpoint: 'protection/required_status_checks', state: 'read' }); }
    else if (cl.status === 404 && /not protected|not enabled/i.test(cl.message)) row.sources.push({ endpoint: 'protection/required_status_checks', state: 'none', status: 404, reason: cl.message });
    else row.sources.push({ endpoint: 'protection/required_status_checks', state: 'unreadable', status: cl.status, reason: cl.message });
    // A classic "not protected" 404 confirms nothing about rulesets; only a read of either endpoint
    // that returned the branch's rules is a measurement.
    if (!readOne) {
      row.measured = false;
      summary.branches.push(row);
      unread.push(`${branch}: ${row.sources.map((s) => `${s.endpoint} ${s.status ?? ''} ${s.reason}`.replace(/\s+/g, ' ').trim()).join('; ')}`);
      continue;
    }
    row.measured = true;
    if (row.sources.some((s) => s.state === 'unreadable')) row.partial = 'one required-check source could not be read; its checks are not in this comparison';

    // Which app reported each check on the branch tip: a required check another app reports is
    // that app's, not a workflow's. Unread, every unpinned check is judged against the workflows.
    let head = null;
    if (required.size) {
      const runs = api(`repos/${slug}/commits/${b}/check-runs?per_page=100`);
      const st = api(`repos/${slug}/commits/${b}/status`);
      if (runs.ok || st.ok) {
        head = new Map();
        const put = (name, app) => { if (!head.has(name)) head.set(name, []); if (!head.get(name).includes(app)) head.get(name).push(app); };
        for (const r of (runs.ok && runs.body?.check_runs) || []) if (r?.name) put(r.name, r.app?.slug || 'unknown-app');
        for (const s of (st.ok && st.body?.statuses) || []) if (s?.context) put(s.context, 'commit-status');
      }
      row.branchTipRead = !!head;
    }

    const list = [...required.values()].sort((x, y) => (x.context < y.context ? -1 : x.context > y.context ? 1 : 0));
    const cmp = compareRequired(list, produced, head);
    row.required = list.length;
    row.produced = cmp.produced.length;
    if (cmp.notApplicable.length) row.notApplicable = cmp.notApplicable;
    if (cmp.external.length) row.external = cmp.external;
    if (cmp.coveredByWild.length) row.coveredByUnresolved = cmp.coveredByWild;
    row.orphans = cmp.orphans.length;
    summary.branches.push(row);
    const wildNote = produced.wild.length
      ? ` ${produced.wild.length} job name(s) could not be settled statically and may produce names starting with ${produced.wild.map((w) => JSON.stringify(w.prefix)).join(', ')}; this name matches none of them.`
      : '';
    for (const o of cmp.orphans) {
      const near = produced.names.map((n) => n.name).filter((n) => n.toLowerCase() === o.context.toLowerCase() || n.split(' (')[0] === o.context.split(' (')[0]).slice(0, 3);
      findings.push({
        rule: RULE_ORPHAN, path: placeOf(branch, o.context), sev: 'med', cwe: 'CWE-693', branch, check: o.context, source: o.source,
        detail: `${branch} requires the status check ${JSON.stringify(o.context)} (${o.source === 'ruleset' ? 'a ruleset' : o.source === 'classic' ? 'classic branch protection' : 'a ruleset and classic branch protection'}${o.appId != null ? ', pinned to GitHub Actions' : ''}) and no workflow in ${WORKFLOWS_DIR} produces a check by that name: it never reports, so every merge waits on it, and dropping the requirement to unblock work removes the gate.${near.length ? ` Closest produced: ${near.map((n) => JSON.stringify(n)).join(', ')}.` : ''}${wildNote}`,
      });
    }
  }
  if (!summary.branches.some((r) => r.measured)) {
    return { summary, unmeasured: `no required-check source could be read (${unread.join(' | ')}) — reading rulesets needs repository read access and classic protection needs admin; this is not a clean result` };
  }
  if (unread.length) summary.unmeasuredBranches = unread;
  findings.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return { findings, summary };
}

export function actionsHealth(repoDir, env = process.env, { api = ghApi } = {}) {
  const remote = scannedGit(repoDir, ['remote', 'get-url', 'origin']);
  const slug = remote.status === 0 ? githubSlug(remote.stdout) : null;
  const voided = (why) => ({ tool: 'actions-health', summary: { findings: 0, byRule: {}, filesScanned: 0, void: true, voidReason: why }, findings: [] });
  if (!slug) return voided('origin is not a github.com repository — Actions health does not apply, which is not a clean result');
  const gh = (path) => {
    const r = api(path);
    if (!r.ok) throw Object.assign(new Error(r.status === null && /not on PATH/.test(r.message) ? r.message : `gh api ${path.split('?')[0]}: ${r.message}`), { void: true });
    return r.body;
  };
  let out;
  try {
    const repo = gh(`repos/${slug}`);
    const runs = gh(`repos/${slug}/actions/runs?per_page=${num(env.CW_ACTIONS_HEALTH_RUNS, 30)}`).workflow_runs || [];
    const newest = [...runs].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, num(env.CW_ACTIONS_HEALTH_JOB_RUNS, 10));
    const jobsByRun = {};
    for (const r of newest) jobsByRun[r.id] = gh(`repos/${slug}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`).jobs || [];
    out = assess({ repo, runs, jobsByRun }, { streakMin: num(env.CW_ACTIONS_HEALTH_STREAK, 3) });
    if (out.summary.void) return out;
    const branches = String(env.CW_ACTIONS_HEALTH_BRANCHES || '').split(',').map((x) => x.trim()).filter(Boolean);
    const rc = requiredCheckOrphans({ slug, branches: branches.length ? branches : [repo.default_branch], repoDir, api });
    return mergeRequiredChecks(out, rc);
  } catch (e) {
    if (e.void) return voided(`could not read Actions for ${slug}: ${e.message}`);
    throw e;
  }
}

/** Fold required-check-orphan into an assessed report: findings in, or its reason in summary.unmeasured. */
export function mergeRequiredChecks(out, rc) {
  const summary = { ...out.summary, requiredChecks: rc.summary };
  const findings = [...out.findings];
  if (rc.unmeasured) {
    summary.unmeasured = [...(summary.unmeasured || []), { rule: RULE_ORPHAN, reason: rc.unmeasured }];
  } else {
    const byRule = { ...summary.byRule };
    for (const f of rc.findings) { findings.push(f); byRule[f.rule] = (byRule[f.rule] || 0) + 1; }
    summary.byRule = byRule;
    summary.findings = findings.length;
  }
  return { ...out, summary, findings };
}

if (isMainModule(import.meta.url)) {
  let out;
  try { out = actionsHealth(resolve(process.argv[2] || '.')); }
  catch (e) { process.stderr.write(`actions-health: ${e.message}\n`); process.exitCode = 2; }
  if (out) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    process.exitCode = out.summary.void && /could not read|not on PATH/.test(out.summary.voidReason) ? 2 : 0;
  }
}
