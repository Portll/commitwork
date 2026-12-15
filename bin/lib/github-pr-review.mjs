// bin/lib/github-pr-review.mjs — a commitwork SARIF's findings, shown on the pull request that was
// scanned, through the REST API with the job's own token. action.yml calls it through
// `node bin/lib/github-action.mjs review`; review/action.yml through `... post`.
//
// Two things are written, and nothing else:
// - a review of event COMMENT holding inline comments on lines the pull request changed, posted only
//   when a run finds something on a changed line no earlier review reported. It never approves and
//   never requests changes, so it cannot block a merge; `fail-on` stays the gate.
// - one summary comment, found again by its marker and edited in place when a run changes it, so the pull
//   request carries the current state without a new comment per push. It is created only once
//   there is a finding to show.
// Each inline comment carries a marker keyed on the finding's line-free identity (partialFingerprints
// commitworkIdentity/v1), so a finding that moved lines is not posted twice. Only markers in comments
// by a trusted author count, so a contributor cannot silence a finding by pasting its marker.
//
// fact: a GITHUB_TOKEN on a pull_request event from a fork is read-only / its run hands off to a workflow_run job that holds a write token and runs no pull request code (expiry: if GitHub changes fork token scopes, prev: missing)
// fact: a review comment's line must be on the RIGHT side of the pull request's diff / one line outside it makes GitHub refuse the whole review with 422 (expiry: never, prev: missing)
// fact: pull_request checks out refs/pull/N/merge by default / its line numbers can differ from the head commit's, so inline comments need the head commit checked out (expiry: never, prev: missing)
//
// env, read at call time: GITHUB_TOKEN, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY,
// GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_RUN_ID, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY,
// CW_REVIEW_DRY_RUN (a path: write the requests there instead of sending them),
// CW_REVIEW_AUTHORS (comma-separated logins whose markers count; default github-actions[bot]).
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readSarif } from '../../monitor/sarif-read.mjs';

export const REVIEW_LEVELS = Object.freeze(['error', 'warning', 'note']);
export const REVIEW_SCOPES = Object.freeze(['diff', 'all']);
export const MAX_COMMENTS_CEILING = 50;
export const HANDOFF_FILE = 'commitwork-review.json';
export const SUMMARY_MARKER = '<!-- commitwork-summary -->';
const RANK = { error: 3, warning: 2, note: 1 };
const FINGERPRINT_KEY = 'commitworkIdentity/v1';
const FINGERPRINT_RE = /^[0-9a-f]{8,64}(?::\d{1,6})?$/;
const MARKER_RE = /<!-- commitwork-finding ([0-9a-f]{8,64}(?::\d{1,6})?) -->/g;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const LIST_CAP = 30;
const RUN_LINK_OPEN = '[The run that last changed this comment](';
// Two summaries that differ only in the run they link say the same thing: no edit, so a push that changes nothing writes nothing.
const sameSummary = (a, b) => { const strip = (t) => String(t).split('\n').filter((l) => !l.startsWith(RUN_LINK_OPEN)).join('\n'); return strip(a) === strip(b); };
const MESSAGE_CAP = 1000;
const PAGE_CAP = 30; // 3000 rows: the pull request files endpoint stops at 3000 files anyway
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const short = (s, n) => String(s).slice(0, n);

/** The new-file line numbers a review comment may sit on: added and context lines of every hunk. */
export function commentableLines(patch) {
  const lines = new Set();
  let next = 0;
  let inHunk = false;
  for (const l of String(patch || '').split('\n')) {
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (h) { next = Number(h[1]); inHunk = true; continue; }
    if (!inHunk || l.startsWith('\\')) continue;
    if (l.startsWith('+') || l.startsWith(' ')) lines.add(next++);
    else if (l === '') lines.add(next++); // a blank context line whose leading space an editor stripped
  }
  return lines;
}

/**
 * The results of a commitwork SARIF, as the review needs them, through the one SARIF reader.
 * `state` is ok, or the reader's state for a log that cannot be judged. commitwork marks a run with a
 * lane that did not measure as unsuccessful, so a zero-result log of that run reads tool-failed: it
 * is a measured zero with lanes missing, not a void, and its reason is the unmeasured line.
 * untrusted: the log came from a run this job did not control, so no link in it is kept.
 */
export function readFindings(path, { untrusted = false } = {}) {
  const s = readSarif(path);
  if (s.state === 'tool-failed') {
    const why = s.reason === 'executionSuccessful=false' ? 'the run found nothing and names lanes that did not measure; the job\'s SARIF lists them' : s.reason;
    return { state: 'ok', findings: [], unmeasured: [short(why, 300)], dismissed: 0 };
  }
  if (s.state !== 'ok') return { state: s.state, why: s.reason, findings: [], unmeasured: [] };
  const run = s.runs[0];
  const rules = new Map((run.tool?.driver?.rules || []).map((r) => [r?.id, r || {}]));
  const findings = [];
  let dismissed = 0;
  for (const r of run.results) {
    if (!r || !(r.level in RANK)) continue;
    // A dismissal or an exclusion marker already on the base commit is accepted: not shown again. One
    // that this change adds is under review, so it is still shown: a change cannot silence itself.
    if (Array.isArray(r.suppressions) && r.suppressions.some((x) => x && x.status === 'accepted')) { dismissed++; continue; }
    const loc = r.locations?.[0]?.physicalLocation;
    const rule = rules.get(r.ruleId) || {};
    const path = short(loc?.artifactLocation?.uri || '', 500);
    const line = Number.isSafeInteger(loc?.region?.startLine) && loc.region.startLine > 0 ? loc.region.startLine : 0;
    const message = String(r.message?.text || '');
    const given = String(r.partialFingerprints?.[FINGERPRINT_KEY] || '');
    // A marker's text goes into an HTML comment: anything but the export's own shape is hashed, so it cannot close one.
    const fingerprint = FINGERPRINT_RE.test(given) ? given : sha(`${given}|${r.ruleId}|${path}|${message}`).slice(0, 32);
    findings.push({
      ruleId: short(r.ruleId || '', 200), level: r.level, severity: short(r.properties?.severity || '', 10),
      lane: short(r.properties?.lane || rule.properties?.lane || '', 100), path, line, message, fingerprint,
      ruleText: short(rule.shortDescription?.text || '', 300), helpUri: untrusted ? '' : String(rule.helpUri || ''),
    });
  }
  const unmeasured = (run.invocations?.[0]?.toolExecutionNotifications || [])
    .filter((n) => n && n.level === 'warning').map((n) => short(n.message?.text || n.descriptor?.id || '', 300));
  return { state: 'ok', findings, unmeasured, dismissed };
}

// A secret scanner's message can quote the secret. A pull request comment is readable by everyone
// who can read the pull request and outlives a force-push, so the comment names the rule and place only.
export const isSecretFinding = (f) => /^secrets/.test(f.lane) || /^(secrets|secretsBetterleaks|secretsHistory|mainframeSecrets)(\/|$)/.test(f.ruleId);

/** Plain text in a fence no scanner text can close, so it cannot mention anyone, link or render markup. */
export function fenced(text) {
  let t = String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  if (t.length > MESSAGE_CAP) t = `${t.slice(0, MESSAGE_CAP)}…`;
  const longest = Math.max(0, ...[...t.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${t}\n${fence}`;
}

const inlineCode = (s) => `\`${String(s).replace(/`/g, "'").replace(/[\r\n]+/g, ' ')}\``;
const safeHelp = (u) => (/^https:\/\/[^\s<>()"'`]+$/.test(u) ? u : '');
export const markerOf = (fp) => `<!-- commitwork-finding ${fp} -->`;
const severityOf = (f) => ({ crit: 'critical', high: 'high', med: 'medium', low: 'low' })[f.severity] || f.level;
const whatOf = (f) => (isSecretFinding(f) ? 'a secret-scanning rule matched' : String(f.message || f.ruleText).replace(/[\r\n]+/g, ' ').slice(0, 200));

export function commentBody(f) {
  const lines = [`**commitwork · ${severityOf(f)}** · ${inlineCode(f.ruleId || 'finding')}${f.lane ? ` · lane ${inlineCode(f.lane)}` : ''}`, ''];
  if (isSecretFinding(f)) lines.push('A secret-scanning rule matched this line. Its text is not repeated here; read it in the job\'s SARIF.');
  else lines.push(fenced(f.message || f.ruleText || f.ruleId));
  const help = safeHelp(f.helpUri);
  if (help) lines.push('', `[About this rule](${help})`);
  lines.push('', markerOf(f.fingerprint));
  return lines.join('\n');
}

const trusted = (it, authors) => authors.has(String(it?.user?.login || ''));

/** Every finding marker in bodies written by a trusted author. */
export function seenMarkers(items, authors) {
  const seen = new Set();
  for (const it of items) if (trusted(it, authors)) for (const m of String(it.body || '').matchAll(MARKER_RE)) seen.add(m[1]);
  return seen;
}

/** The summary comment a trusted author wrote earlier, or null. The oldest wins if there are two. */
export const findSummary = (issueComments, authors) =>
  [...issueComments].filter((c) => trusted(c, authors) && String(c.body || '').startsWith(SUMMARY_MARKER))
    .sort((a, b) => (a.id || 0) - (b.id || 0))[0] || null;

const order = (a, b) => RANK[b.level] - RANK[a.level] || cmp(a.path, b.path) || a.line - b.line || cmp(a.ruleId, b.ruleId) || cmp(a.fingerprint, b.fingerprint);

/**
 * Where each finding goes. files: Map of repository-relative path → Set of commentable lines, or null
 * when GitHub sent no patch for it (binary or too large). prefix: the scanned directory's path inside
 * the repository, '' at its root. inline: false keeps every finding out of inline comments.
 */
export function planReview({ findings, files, seen = new Set(), minLevel = 'warning', maxComments = 25, scope = 'diff', prefix = '', inline = true }) {
  const plan = { comments: [], inline: [], onChangedLines: [], inChangedFiles: [], elsewhere: [], untouched: 0, already: 0, belowLevel: 0, unplaced: 0 };
  for (const f of [...findings].sort(order)) {
    if (RANK[f.level] < RANK[minLevel]) { plan.belowLevel++; continue; }
    if (!f.path) { plan.unplaced++; if (scope === 'all') plan.elsewhere.push({ ...f, repoPath: '' }); continue; }
    const repoPath = prefix ? `${prefix}/${f.path}` : f.path;
    const g = { ...f, repoPath };
    if (files.has(repoPath)) {
      const lines = files.get(repoPath);
      if (f.line > 0 && lines && lines.has(f.line)) plan.onChangedLines.push(g);
      else plan.inChangedFiles.push(g);
    } else if (scope === 'all') plan.elsewhere.push(g);
    else plan.untouched++;
  }
  if (inline) {
    const fresh = plan.onChangedLines.filter((f) => !seen.has(f.fingerprint));
    plan.already = plan.onChangedLines.length - fresh.length;
    plan.inline = fresh.slice(0, maxComments);
    plan.comments = plan.inline.map((f) => ({ path: f.repoPath, line: f.line, side: 'RIGHT', body: commentBody(f) }));
  }
  return plan;
}

const listLine = (f) => {
  const where = f.repoPath ? inlineCode(f.repoPath + (f.line > 0 ? `:${f.line}` : '')) : 'no file';
  return `- **${severityOf(f)}** ${inlineCode(f.ruleId)} at ${where}: ${inlineCode(whatOf(f))}`;
};

/** The summary comment: the current state of every finding the review settings show, not only new ones. */
export function summaryBody(plan, { unmeasured = [], runUrl = '', headSha = '', headMismatch = false, inlineRefused = '', minLevel = 'warning', scope = 'diff' } = {}) {
  const inChanged = plan.onChangedLines.length + plan.inChangedFiles.length;
  const at = headSha ? ` at ${inlineCode(headSha.slice(0, 12))}` : '';
  const lines = [SUMMARY_MARKER, '### commitwork', ''];
  lines.push(inChanged
    ? `${inChanged} finding(s) at level ${minLevel} or above in files this pull request changes${at}, ${plan.onChangedLines.length} of them on changed lines.`
    : `No finding at level ${minLevel} or above in files this pull request changes${at}.`);
  if (headMismatch) lines.push('', 'The scanned checkout is not this pull request\'s head commit, so line numbers may not match the diff and nothing is placed inline. Check out `github.event.pull_request.head.sha` to get inline comments.');
  if (inlineRefused) lines.push('', `GitHub refused the inline comments (${inlineCode(short(inlineRefused, 200))}), so the findings on changed lines are listed here only.`);
  const list = (title, xs) => {
    if (!xs.length) return;
    lines.push('', title, '', ...xs.slice(0, LIST_CAP).map(listLine));
    if (xs.length > LIST_CAP) lines.push(`- and ${xs.length - LIST_CAP} more, in the job's SARIF`);
  };
  list('On changed lines:', plan.onChangedLines);
  list('Elsewhere in changed files:', plan.inChangedFiles);
  list('In files this pull request does not change:', plan.elsewhere);
  const quiet = [];
  if (plan.untouched) quiet.push(`${plan.untouched} in files this pull request does not change${scope === 'diff' ? ' (`review-scope: all` lists them)' : ''}`);
  if (plan.belowLevel) quiet.push(`${plan.belowLevel} below level ${minLevel}`);
  if (plan.unplaced && scope === 'diff') quiet.push(`${plan.unplaced} with no file`);
  if (plan.dismissed) quiet.push(`${plan.dismissed} dismissed or excluded on the base commit`);
  if (quiet.length) lines.push('', `Not listed: ${quiet.join(', ')}.`);
  if (unmeasured.length) {
    lines.push('', `${unmeasured.length} lane(s) did not measure, so they are neither clean nor a finding:`, '');
    lines.push(...unmeasured.slice(0, LIST_CAP).map((u) => `- ${inlineCode(u)}`));
  }
  if (runUrl) lines.push('', `${RUN_LINK_OPEN}${runUrl}) has the SARIF and every lane's report. This comment is edited in place whenever a run changes it.`);
  return lines.join('\n');
}

export const reviewBody = (n) => `commitwork: ${n} new finding(s) on changed lines. The commitwork comment on this pull request lists every finding.`;

// ── GitHub ───────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, message, where) { super(`${where}: ${status} ${message}`); this.status = status; }
}

export function client({ apiUrl, token, fetchImpl = fetch }) {
  const base = String(apiUrl || 'https://api.github.com').replace(/\/+$/, '');
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
        'user-agent': 'commitwork-action', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* a non-JSON error page; the status says enough */ }
    if (!res.ok) throw new ApiError(res.status, (json && json.message) || res.statusText || 'request failed', `${method} ${path.split('?')[0]}`);
    return json;
  };
  return {
    get: (path) => call('GET', path),
    post: (path, body) => call('POST', path, body),
    patch: (path, body) => call('PATCH', path, body),
    async all(path) {
      const out = [];
      for (let page = 1; page <= PAGE_CAP; page++) {
        const rows = await call('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
        if (!Array.isArray(rows)) throw new ApiError(0, 'expected a list', `GET ${path}`);
        out.push(...rows);
        if (rows.length < 100) return out;
      }
      throw new ApiError(0, `more than ${PAGE_CAP * 100} rows; refusing to judge from a partial list`, `GET ${path}`);
    },
  };
}

// fact: a workflow command's properties end at a comma or colon / escaping them keeps a file name from adding a property (expiry: never, prev: missing)
const prop = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C');
const data = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const plain = (s) => String(s).replace(/[\r\n]+/g, ' ').slice(0, 300);

/** File annotations for findings on changed lines. GitHub shows ten of each kind per step. */
export function fileAnnotations(findings) {
  const kinds = { error: 'error', warning: 'warning', note: 'notice' };
  const shown = { error: 0, warning: 0, notice: 0 };
  const out = [];
  for (const f of [...findings].sort(order)) {
    const kind = kinds[f.level];
    if (shown[kind]++ >= 10) continue;
    out.push(`::${kind} file=${prop(f.repoPath)},line=${f.line},title=${prop(`commitwork ${f.ruleId}`)}::${data(isSecretFinding(f) ? 'a secret-scanning rule matched this line' : plain(f.message || f.ruleText))}`);
  }
  return out;
}

/** Reads the pull_request event. */
export function pullOf(event) {
  const pr = event?.pull_request;
  if (!pr || !Number.isSafeInteger(pr.number) || pr.number <= 0) return null;
  const base = String(pr.base?.repo?.full_name || '');
  const headRepo = String(pr.head?.repo?.full_name || '');
  return { number: pr.number, headSha: String(pr.head?.sha || ''), base, headRepo, fork: !headRepo || headRepo !== base };
}

/** What the scan job leaves for the posting job. Everything in it is checked again before use. */
export function readHandoff(path) {
  let h;
  try { h = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { return { ok: false, why: `the hand-off file could not be read (${e.code || e.message})` }; }
  if (!h || h.version !== 1) return { ok: false, why: 'the hand-off file is not version 1' };
  if (!Number.isSafeInteger(h.pull) || h.pull <= 0) return { ok: false, why: 'the hand-off file names no pull request' };
  if (!SHA_RE.test(String(h.headSha)) || !(h.checkoutSha === '' || SHA_RE.test(String(h.checkoutSha)))) return { ok: false, why: 'the hand-off file holds a malformed commit' };
  const prefix = String(h.prefix ?? '');
  if (prefix.length > 500 || !/^[A-Za-z0-9._/ -]*$/.test(prefix) || prefix.startsWith('/') || prefix.split('/').includes('..')) return { ok: false, why: 'the hand-off file holds a prefix outside the repository' };
  return { ok: true, pull: h.pull, headSha: h.headSha, checkoutSha: h.checkoutSha, prefix };
}

function outputsAndSummary(result, env, log) {
  if (env.GITHUB_OUTPUT) {
    const o = { review: result.outcome, 'review-comments': result.comments, 'review-url': result.url, 'summary-url': result.summaryUrl, 'review-handoff': result.handoff, failed: result.failed };
    appendFileSync(env.GITHUB_OUTPUT, Object.entries(o).map(([k, v]) => `${k}=${v}\n`).join(''));
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const links = [result.url && `[review](${result.url})`, result.summaryUrl && `[summary comment](${result.summaryUrl})`].filter(Boolean).join(', ');
    appendFileSync(env.GITHUB_STEP_SUMMARY, `\n#### commitwork review\n\n${result.outcome}${result.detail ? `: ${plain(result.detail)}` : ''}${links ? ` (${links})` : ''}\n`);
  }
  const kind = result.failed ? 'error' : (['fork-handoff', 'not-a-pull-request'].includes(result.outcome) ? 'warning' : '');
  if (kind) log(`::${kind}::${data(`commitwork review: ${result.outcome}${result.detail ? ` — ${result.detail}` : ''}`)}`);
  return result;
}

const fresh = () => ({ outcome: '', failed: false, comments: 0, url: '', summaryUrl: '', handoff: '', detail: '' });
const failure = (e) => (e.status === 403 || e.status === 401 ? 'forbidden' : 'api-error');
const runUrlOf = (env) => (env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL.replace(/\/+$/, '')}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : '');
const authorsOf = (env) => new Set(String(env.CW_REVIEW_AUTHORS || 'github-actions[bot]').split(',').map((s) => s.trim()).filter(Boolean));
const filesOf = async (gh, repo, pull) => new Map((await gh.all(`/repos/${repo}/pulls/${pull}/files`))
  .map((f) => [String(f.filename), typeof f.patch === 'string' ? commentableLines(f.patch) : null]));

/**
 * The inline review and the summary comment, for one pull request. Returns the result's fields;
 * throws an ApiError for a GitHub failure, which the caller names.
 */
export async function publish({ gh, repo, pull, headSha, sarif, prefix, inline, minLevel, maxComments, scope, authors, runUrl, dryRun = '' }) {
  const pullPath = `/repos/${repo}/pulls/${pull}`;
  const files = await filesOf(gh, repo, pull);
  const seen = seenMarkers(await gh.all(`${pullPath}/comments`), authors);
  const existing = findSummary(await gh.all(`/repos/${repo}/issues/${pull}/comments`), authors);
  const plan = planReview({ findings: sarif.findings, files, seen, minLevel, maxComments, scope, prefix, inline });
  plan.dismissed = sarif.dismissed || 0;
  const requests = [];
  const send = async (method, path, body) => {
    requests.push({ method, path, body });
    if (dryRun) return { html_url: '' };
    return method === 'POST' ? gh.post(path, body) : gh.patch(path, body);
  };

  const out = { outcome: 'nothing-new', comments: 0, url: '', summaryUrl: existing ? String(existing.html_url || '') : '', detail: '' };
  let inlineRefused = '';
  if (plan.comments.length) {
    try {
      const r = await send('POST', `${pullPath}/reviews`, { commit_id: headSha, event: 'COMMENT', body: reviewBody(plan.comments.length), comments: plan.comments });
      Object.assign(out, { outcome: 'posted', comments: plan.comments.length, url: String(r?.html_url || '') });
    } catch (e) {
      if (e.status !== 422) throw e;
      inlineRefused = e.message; // GitHub refused a line: the summary carries them instead, so none is lost.
    }
  }
  const body = summaryBody(plan, { unmeasured: sarif.unmeasured, runUrl, headSha, headMismatch: !inline, inlineRefused, minLevel, scope });
  const anything = plan.onChangedLines.length + plan.inChangedFiles.length + plan.elsewhere.length > 0;
  if (existing && !sameSummary(existing.body, body)) {
    const r = await send('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
    out.summaryUrl = String(r?.html_url || out.summaryUrl);
    if (out.outcome === 'nothing-new') out.outcome = 'updated';
  } else if (!existing && anything) {
    const r = await send('POST', `/repos/${repo}/issues/${pull}/comments`, { body });
    out.summaryUrl = String(r?.html_url || '');
    if (out.outcome === 'nothing-new') out.outcome = 'updated';
  }
  if (inlineRefused) Object.assign(out, { outcome: 'posted-without-inline', detail: `GitHub refused an inline line (${inlineRefused})` });
  if (out.outcome === 'nothing-new') out.detail = `${plan.already} on changed lines already reported, ${plan.untouched} in unchanged files, ${plan.belowLevel} below ${minLevel}`;
  if (dryRun) {
    writeFileSync(dryRun, `${JSON.stringify(requests, null, 2)}\n`);
    out.detail = `dry run, ${requests.length} request(s) written to ${dryRun}`;
  }
  return out;
}

/**
 * The `review` mode, in the scan job on a pull_request event. handoff: write the hand-off file and
 * make no request, so the scan job needs no write permission. A fork's run hands off and annotates.
 * Never throws for a GitHub failure: the outcome names it and `failed` carries it to the verdict step.
 */
export async function review({ sarifPath, prefix, checkoutSha, minLevel, maxComments, scope, handoff = false, handoffPath = '', env = process.env, fetchImpl = fetch, log = console.log }) {
  const result = fresh();
  const done = (outcome, detail = '', extra = {}) => outputsAndSummary(Object.assign(result, { outcome, detail }, extra), env, log);
  const fail = (outcome, detail) => done(outcome, detail, { failed: true });

  if (env.GITHUB_EVENT_NAME !== 'pull_request') return done('not-a-pull-request', `pr-review works on pull_request events; this run is ${env.GITHUB_EVENT_NAME || 'unknown'}`);
  let event;
  try { event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')); } catch (e) { return fail('api-error', `the event payload could not be read (${e.code || e.message})`); }
  const pull = pullOf(event);
  if (!pull || !SHA_RE.test(pull.headSha)) return fail('api-error', 'the event payload names no pull request and head commit');
  if (!REPO_RE.test(String(env.GITHUB_REPOSITORY || ''))) return fail('api-error', 'GITHUB_REPOSITORY is not owner/name');
  const sarif = readFindings(sarifPath);
  if (sarif.state !== 'ok') return fail('no-sarif', `${sarif.state}${sarif.why ? `: ${sarif.why}` : ''}`);
  const inline = checkoutSha === pull.headSha;

  if (handoff || pull.fork) {
    if (!handoffPath) return fail('api-error', 'no hand-off path was given');
    writeFileSync(handoffPath, `${JSON.stringify({ version: 1, pull: pull.number, headSha: pull.headSha, checkoutSha: SHA_RE.test(checkoutSha) ? checkoutSha : '', prefix }, null, 2)}\n`);
    result.handoff = handoffPath;
    if (pull.fork && !handoff && env.GITHUB_TOKEN) {
      // Annotations need only a read: the changed lines still show the findings if no posting job runs.
      try {
        const files = await filesOf(client({ apiUrl: env.GITHUB_API_URL, token: env.GITHUB_TOKEN, fetchImpl }), env.GITHUB_REPOSITORY, pull.number);
        for (const a of fileAnnotations(planReview({ findings: sarif.findings, files, minLevel, scope: 'diff', prefix, inline }).onChangedLines)) log(a);
      } catch (e) { log(`::warning::${data(`commitwork review: the changed lines could not be read for annotations (${e.message})`)}`); }
    }
    const next = 'upload the review-handoff file and the SARIF as an artifact for a workflow_run job running review/action.yml to post';
    return pull.fork && !handoff
      ? done('fork-handoff', `a pull request from a fork runs with a read-only token; ${next}`)
      : done('handed-off', next);
  }

  if (!env.GITHUB_TOKEN) return fail('no-token', 'pass github-token, or leave it at its default');
  const gh = client({ apiUrl: env.GITHUB_API_URL, token: env.GITHUB_TOKEN, fetchImpl });
  try {
    const out = await publish({ gh, repo: env.GITHUB_REPOSITORY, pull: pull.number, headSha: pull.headSha, sarif, prefix, inline, minLevel, maxComments, scope,
      authors: authorsOf(env), runUrl: runUrlOf(env), dryRun: env.CW_REVIEW_DRY_RUN || '' });
    return done(out.outcome, out.detail, out);
  } catch (e) {
    return fail(failure(e), e.status === 403 ? `${e.message}; the job needs pull-requests: write` : e.message);
  }
}

/**
 * The `post` mode, in a workflow_run job after the scan workflow. The SARIF and the hand-off file
 * came from a run that may have executed a contributor's workflow file, so both are untrusted:
 * the pull request must exist, be open, and have as its head the commit and repository the
 * triggering run was for; findings are placed only on that pull request's own diff; no link from
 * the SARIF is kept. The review settings are this job's inputs, never the artifact's.
 */
export async function post({ sarifPath, handoffPath, minLevel, maxComments, scope, env = process.env, fetchImpl = fetch, log = console.log }) {
  const result = fresh();
  const done = (outcome, detail = '', extra = {}) => outputsAndSummary(Object.assign(result, { outcome, detail }, extra), env, log);
  const fail = (outcome, detail) => done(outcome, detail, { failed: true });

  if (env.GITHUB_EVENT_NAME !== 'workflow_run') return fail('api-error', `review/action.yml runs on workflow_run events; this run is ${env.GITHUB_EVENT_NAME || 'unknown'}`);
  let run;
  try { run = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).workflow_run; } catch (e) { return fail('api-error', `the event payload could not be read (${e.code || e.message})`); }
  if (!run || run.event !== 'pull_request') return done('not-a-pull-request', `the triggering run was a ${run?.event || 'unknown'} event`);
  if (!REPO_RE.test(String(env.GITHUB_REPOSITORY || ''))) return fail('api-error', 'GITHUB_REPOSITORY is not owner/name');
  const h = readHandoff(handoffPath);
  if (!h.ok) return fail('api-error', h.why);
  if (h.headSha !== run.head_sha) return fail('api-error', 'the hand-off file names another commit than the triggering run');
  const sarif = readFindings(sarifPath, { untrusted: true });
  if (sarif.state !== 'ok') return fail('no-sarif', `${sarif.state}${sarif.why ? `: ${sarif.why}` : ''}`);
  if (!env.GITHUB_TOKEN) return fail('no-token', 'pass github-token, or leave it at its default');

  const gh = client({ apiUrl: env.GITHUB_API_URL, token: env.GITHUB_TOKEN, fetchImpl });
  try {
    const pr = await gh.get(`/repos/${env.GITHUB_REPOSITORY}/pulls/${h.pull}`);
    if (pr?.state !== 'open') return done('nothing-new', `pull request ${h.pull} is not open`);
    if (pr?.head?.sha !== run.head_sha || String(pr?.head?.repo?.full_name || '') !== String(run.head_repository?.full_name || '')) {
      return fail('api-error', `pull request ${h.pull}'s head is not the commit and repository the triggering run was for; nothing was posted`);
    }
    const out = await publish({ gh, repo: env.GITHUB_REPOSITORY, pull: h.pull, headSha: run.head_sha, sarif, prefix: h.prefix, inline: h.checkoutSha === run.head_sha,
      minLevel, maxComments, scope, authors: authorsOf(env), runUrl: runUrlOf(env), dryRun: env.CW_REVIEW_DRY_RUN || '' });
    return done(out.outcome, out.detail, out);
  } catch (e) {
    return fail(failure(e), e.status === 403 ? `${e.message}; the job needs pull-requests: write` : e.message);
  }
}
