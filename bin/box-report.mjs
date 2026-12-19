#!/usr/bin/env node
// bin/box-report.mjs — release-report run on the deploy box itself, by a unit such as ad-security-report.
//
// usage:
//   node bin/box-report.mjs --product <name> --evidence <file> --releases <dir> --serving <sha>
//                           --audience dev|client --to <a,b> --out <dir>
// The box runs it under deno with read, write and net narrowed to these paths and the feeds; no --allow-sys.
// Refreshes the KEV catalogue and the EPSS scores of the evidence's CVEs into a cache, judges the evidence
// with release-report, writes <out>/<product>/<audience>.{json,html}, and mails the report when its verdict
// changed or MAIL_EVERY_HOURS passed since the last mail that was sent. The client audience gets counts and
// verdicts only: no hosts, paths, package names or advisory ids.
// exit: 0 ok · 1 action needed (serving release blocked, or commitwork disagrees with the box) ·
//       2 usage or invalid evidence · 4 evidence or KEV catalogue stale · 5 a report that had to be mailed
//       was not sent by an explicitly chosen transport (none is a dry run, not a failure)
// env, read at call time: CW_NOW · CW_BOX_CACHE (default ~/.commitwork/box-report) · CW_KEV · CW_EPSS ·
//      CW_ADVISORY_INDEX · CW_KEV_URL · CW_EPSS_URL · CW_MAIL_* (lib/mail.mjs)

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMainModule } from '../lib/is-main.mjs';
import { nowISO } from '../lib/clock.mjs';
import { esc } from '../lib/html-escape.mjs';
import { sendMail, selectTransport } from '../lib/mail.mjs';
import { writeAtomic } from '../monitor/lockfile.mjs';
import { epssRecordsFrom } from '../monitor/epss.mjs';
import { buildReport, loadContext, parseEvidence, renderHtml } from './release-report.mjs';

export const MAIL_EVERY_HOURS = 20;
const FETCH_TIMEOUT_MS = 60_000;
const EPSS_BATCH = 100;
const SHA_RE = /^[0-9a-f]{40}$/;
const PRODUCT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ADDR_LIST_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+(,[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)*$/;
// HOME before homedir(): the box runs this under Deno without --allow-sys.
const cacheDir = () => resolve(process.env.CW_BOX_CACHE || join(process.env.HOME || process.env.USERPROFILE || homedir(), '.commitwork', 'box-report'));
const kevUrl = () => process.env.CW_KEV_URL || 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const epssUrl = () => process.env.CW_EPSS_URL || 'https://api.first.org/data/v1/epss';

// ── arguments ──────────────────────────────────────────────────────────────────────────────
const FLAGS = ['product', 'evidence', 'releases', 'serving', 'audience', 'to', 'out'];

/** Every flag once, each value shape-checked; errors refuse the run (exit 2). */
export function parseArgs(argv) {
  const a = {};
  const errors = [];
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    const name = typeof k === 'string' && k.startsWith('--') ? k.slice(2) : null;
    if (!name || !FLAGS.includes(name)) { errors.push(`unknown argument ${JSON.stringify(k)}`); continue; }
    if (v === undefined || v.startsWith('--')) { errors.push(`--${name} needs a value`); continue; }
    if (Object.hasOwn(a, name)) { errors.push(`--${name} given twice`); continue; }
    a[name] = v;
  }
  for (const f of FLAGS) if (!Object.hasOwn(a, f) && !errors.some((e) => e.includes(`--${f} `))) errors.push(`--${f} is required`);
  if (a.product && !PRODUCT_RE.test(a.product)) errors.push('--product must be a lowercase name');
  if (a.serving && !SHA_RE.test(a.serving)) errors.push('--serving must be a full 40-character sha');
  if (a.audience && a.audience !== 'dev' && a.audience !== 'client') errors.push('--audience must be dev or client');
  if (a.to && !ADDR_LIST_RE.test(a.to)) errors.push('--to must be comma-separated addresses');
  return { args: a, errors };
}

// ── feeds ──────────────────────────────────────────────────────────────────────────────────
/** Every CVE any release's verdict names, sorted and unique. */
export function cvesOf(doc) {
  const s = new Set();
  for (const r of doc.releases) {
    if (!r.verdict) continue;
    for (const f of [...r.verdict.findings, ...r.verdict.blocking]) for (const c of f.cves || []) if (/^CVE-\d{4}-\d{4,}$/.test(c)) s.add(c);
  }
  return [...s].sort();
}

async function getJSON(url, fetchImpl) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** Refreshes the KEV cache in place; a failed fetch keeps the cached copy and says so. */
export async function refreshKev(path, fetchImpl) {
  try {
    const j = await getJSON(kevUrl(), fetchImpl);
    if (!j || !Array.isArray(j.vulnerabilities) || !j.dateReleased) throw new Error('not a KEV catalogue');
    writeAtomic(path, JSON.stringify(j));
    return null;
  } catch (e) {
    return `KEV refresh failed (${e.message}); ${existsSync(path) ? 'the cached catalogue is used' : 'no catalogue is cached'}`;
  }
}

/** Adds fresh EPSS scores for `cves` to the cache map; a failed batch keeps what is cached and says so. */
export async function refreshEpss(path, cves, fetchImpl) {
  let cache = {};
  try { cache = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const scores = Object.assign(Object.create(null), cache);
  let failed = 0;
  for (let i = 0; i < cves.length; i += EPSS_BATCH) {
    const batch = cves.slice(i, i + EPSS_BATCH);
    try { Object.assign(scores, epssRecordsFrom(await getJSON(`${epssUrl()}?cve=${batch.join(',')}`, fetchImpl)).scores); }
    catch { failed += batch.length; }
  }
  const sorted = Object.fromEntries(Object.keys(scores).sort().map((k) => [k, scores[k]]));
  writeAtomic(path, `${JSON.stringify(sorted)}\n`);
  return failed ? `EPSS refresh failed for ${failed} of ${cves.length} CVE(s); cached scores are used` : null;
}

// ── audiences ──────────────────────────────────────────────────────────────────────────────
/** The client's copy: verdicts and counts, nothing that names a host, a path, a package or an advisory. */
export function redactForClient(rep) {
  const s = rep.serving;
  return {
    schema: 'commitwork.box-report.client/1',
    product: rep.product,
    evaluated_at: rep.evaluated_at,
    evidence: rep.evidence,
    kev_catalogue: rep.kev.state,
    serving: s ? { sha: s.sha.slice(0, 12), built_at: s.built_at, verdict_status: s.verdict_status, blocked: s.blocked, blocking_findings: s.blocking.length } : null,
    rollback_eligible: rep.rollback_eligible.length,
    exposure_seconds: rep.exposure.totals,
    second_opinion: { performed: rep.second_opinion.performed, findings_judged: rep.second_opinion.findings_judged, disagreements: rep.second_opinion.disagreements.length },
    warnings: rep.warnings.length,
    exit: { code: rep.exit.code, reasons: rep.exit.reasons.map((r) => r.replace(/\b[0-9a-f]{12,40}\b/g, '…')) },
  };
}

const LABEL = { 0: 'clean', 1: 'ACTION NEEDED', 4: 'data stale' };

export function renderClientHtml(c) {
  const row = (k, v) => `<tr><th>${esc(k)}</th><td>${esc(String(v))}</td></tr>`;
  const s = c.serving;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(c.product)} security report</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}th{text-align:left;padding-right:1rem;font-weight:600}</style></head><body>
<h1>${esc(c.product)}: ${esc(LABEL[c.exit.code] || 'failed')}</h1>
<table>${[
    row('Checked', c.evaluated_at),
    row('Serving release', s ? `${s.sha} (${s.verdict_status || 'no verdict'})` : 'none'),
    row('Blocking findings in it', s ? s.blocking_findings : 0),
    row('Evidence age', `${c.evidence.age_hours} h`),
    row('Exploited-vulnerability catalogue', c.kev_catalogue),
    row('Releases cleared for rollback', c.rollback_eligible),
    row('Second opinion', c.second_opinion.performed ? `${c.second_opinion.findings_judged} findings, ${c.second_opinion.disagreements} disagreement(s)` : 'not performed'),
  ].join('')}</table>
${c.exit.reasons.length ? `<ul>${c.exit.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
</body></html>\n`;
}

// ── mail ───────────────────────────────────────────────────────────────────────────────────
/** What a reader would call a change: the verdict, its reasons and the serving release's blocking findings. */
export function fingerprint(rep) {
  const s = rep.serving;
  return JSON.stringify({ code: rep.exit.code, reasons: rep.exit.reasons, serving: s ? s.sha : null,
    blocking: s ? s.blocking.map((f) => `${f.id}|${f.package}|${f.version}`).sort() : [] });
}

export function mailDue(prev, fp, now) {
  if (!prev || prev.fingerprint !== fp) return true;
  return Date.parse(now) - Date.parse(prev.sent_at) >= MAIL_EVERY_HOURS * 3600_000;
}

function mailText(rep, audience) {
  const s = rep.serving;
  const lines = [
    `${rep.product}: ${LABEL[rep.exit.code] || 'failed'} (checked ${rep.evaluated_at})`,
    '',
    `Serving: ${s ? `${s.sha.slice(0, 12)}, verdict ${s.verdict_status || 'none'}${s.blocked ? ', BLOCKED' : ''}` : 'nothing'}`,
    `Evidence: ${rep.evidence.age_hours} h old; KEV catalogue ${rep.kev.state}`,
  ];
  for (const r of rep.exit.reasons) lines.push(`- ${audience === 'client' ? r.replace(/\b[0-9a-f]{12,40}\b/g, '…') : r}`);
  if (audience === 'dev' && s) for (const f of s.blocking) lines.push(`  blocking: ${f.id} in ${f.package}@${f.version} (${f.reason})`);
  lines.push('', 'The full report is on the box with the unit\'s state.');
  return `${lines.join('\n')}\n`;
}

// ── run ────────────────────────────────────────────────────────────────────────────────────
export async function main(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const { args, errors } = parseArgs(argv);
  if (errors.length) { io.err(`box-report: ${errors.join('; ')}\n`); return 2; }

  let text;
  try { text = readFileSync(args.evidence, 'utf8'); } catch (e) { io.err(`box-report: cannot read the evidence (${e.code || e.message})\n`); return 2; }
  const parsed = parseEvidence(text, 'evidence');
  if (parsed.errors) { io.err(`box-report: ${parsed.errors.join('; ')}\n`); return 2; }
  const doc = parsed.doc;
  const warnings = [...(parsed.warnings || [])];
  if (doc.product !== args.product) warnings.push(`the evidence names product ${doc.product}, not ${args.product}`);
  if (doc.serving !== args.serving) warnings.push(`the unit says ${args.serving.slice(0, 12)} serves; the evidence names ${doc.serving ? doc.serving.slice(0, 12) : 'nothing'}`);
  if (!existsSync(join(args.releases, args.serving))) warnings.push('the serving release is not in the releases directory');

  const cache = cacheDir();
  mkdirSync(cache, { recursive: true });
  // Pinned here so release-report's loaders read only the cache, never a default outside the sandbox.
  process.env.CW_KEV ||= join(cache, 'kev.json');
  process.env.CW_EPSS ||= join(cache, 'epss.json');
  process.env.CW_ADVISORY_INDEX ||= join(cache, 'advisory-index.json');
  for (const w of [await refreshKev(process.env.CW_KEV, fetchImpl), await refreshEpss(process.env.CW_EPSS, cvesOf(doc), fetchImpl)]) if (w) warnings.push(w);

  const now = nowISO();
  const rep = buildReport(doc, loadContext(now), warnings);
  const view = args.audience === 'client' ? redactForClient(rep) : rep;
  const dir = join(resolve(args.out), args.product);
  mkdirSync(dir, { recursive: true });
  writeAtomic(join(dir, `${args.audience}.json`), `${JSON.stringify(view, null, 1)}\n`);
  writeAtomic(join(dir, `${args.audience}.html`), args.audience === 'client' ? renderClientHtml(view) : renderHtml(rep));

  const statePath = join(dir, `${args.audience}.mail.json`);
  let prev = null;
  try { prev = JSON.parse(readFileSync(statePath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const fp = fingerprint(rep);
  let code = rep.exit.code;
  if (mailDue(prev, fp, now)) {
    const res = await sendMail({
      to: args.to,
      subject: `${args.product} security report: ${LABEL[code] || 'failed'}`,
      text: mailText(rep, args.audience),
      html: args.audience === 'client' ? renderClientHtml(view) : null,
      idempotencyKey: `${args.product}-${args.audience}-${now}`,
    }, { fetchImpl });
    if (res.ok) writeAtomic(statePath, `${JSON.stringify({ fingerprint: fp, sent_at: now })}\n`);
    else if (res.status !== 'dry-run' && (selectTransport().explicit || selectTransport().bad)) { io.err(`box-report: the report was not mailed (${res.status}${res.reason ? `: ${res.reason}` : ''})\n`); code = 5; }
    io.out(`box-report: mail ${res.status} to ${args.audience}\n`);
  } else io.out(`box-report: unchanged since the mail at ${prev.sent_at}; not mailed\n`);
  io.out(`box-report: ${args.product} ${args.audience} ${LABEL[rep.exit.code] || 'failed'}${rep.exit.reasons.length ? ` (${rep.exit.reasons.join('; ')})` : ''}\n`);
  return code;
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
