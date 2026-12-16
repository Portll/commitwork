// bin/lib/github-action.mjs — the decisions action.yml delegates, kept here so a test can run them.
// fact: `commitwork run` exits 0 over high-severity findings / its status says whether lanes executed, so the step is judged from the SARIF (expiry: never, prev: missing)

// usage: node bin/lib/github-action.mjs tools <check|group> [repo]
//        node bin/lib/github-action.mjs pipeline <sarif> <report dir> <repo> <base commit|-|unavailable> <cache dir|-> <dismissals file>
//        node bin/lib/github-action.mjs report <sarif> <run exit> <export exit> <fail-on> <fail-on-unmeasured>
//        node bin/lib/github-action.mjs review <sarif> <prefix> <checkout sha> <level> <max comments> <scope> <post|handoff> <hand-off path>
//        node bin/lib/github-action.mjs post <sarif> <hand-off file> <level> <max comments> <scope>
//          (both in bin/lib/github-pr-review.mjs; its env is listed there)
// env, read at call time: GITHUB_OUTPUT, GITHUB_STEP_SUMMARY (appended to when set)
// exit: 0 done, and for report the step's verdict is the `failed` output · 2 usage
import { readFileSync, appendFileSync } from 'node:fs';
import { isMainModule } from '../../lib/is-main.mjs';

export const FAIL_ON = Object.freeze(['error', 'warning', 'note', 'none']);
const RANK = { error: 3, warning: 2, note: 1 };

/**
 * Catalogued scanners the selected lanes require, sorted. `missing` names required tools the catalogue
 * cannot install. With a repo, a lane whose path gates cannot pass there (no .git, none of the files it
 * reads, no source of its languages) is left out, because `commitwork run` skips that lane whether or
 * not its scanner is installed: installing it costs the runner time and changes no result. `gated`
 * names those lanes and why, so the log says what was not installed and on what evidence.
 */
export async function laneTools(target, repo = null) {
  const { selectChecks, pathGates } = await import('../commitwork.mjs');
  const { loadCatalog } = await import('../setup.mjs');
  const manifest = JSON.parse(readFileSync(new URL('../../manifests/security-baseline.json', import.meta.url), 'utf8'));
  const catalog = loadCatalog().tools || {};
  const gated = [];
  const lanes = selectChecks(manifest, target).filter((c) => {
    if (!repo) return true;
    const g = pathGates(c, repo);
    if (!g.applies && (c.requires?.tools || []).length) gated.push({ lane: c.id, why: g.why });
    return g.applies;
  });
  const wanted = new Set(lanes.flatMap((c) => c.requires?.tools || []));
  const sorted = [...wanted].sort();
  return { tools: sorted.filter((t) => catalog[t]), missing: sorted.filter((t) => !catalog[t]), gated };
}

/** What a commitwork SARIF log says. `state` is ok, absent (ENOENT) or unreadable; only ok carries counts. */
export function readSarifSummary(path) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (e) { return { state: e.code === 'ENOENT' ? 'absent' : 'unreadable', why: e.code || e.message }; }
  let run;
  try { run = JSON.parse(raw).runs[0]; } catch (e) { return { state: 'unreadable', why: e.message }; }
  if (!run || !Array.isArray(run.results)) return { state: 'unreadable', why: 'runs[0].results is not an array' };
  // A result with an accepted suppression (an exclusion marker already on the base branch, or a
  // dismissal) is a recorded judgement and does not count toward fail-on; one under review (a marker
  // this change adds) still counts until the change merges. A rejected suppression suppresses nothing.
  const levels = { error: 0, warning: 0, note: 0 };
  const suppressed = { accepted: 0, underReview: 0 };
  for (const r of run.results) {
    const supp = Array.isArray(r.suppressions) ? r.suppressions : [];
    if (supp.some((x) => x && x.status === 'accepted')) { suppressed.accepted++; continue; }
    if (supp.some((x) => x && x.status === 'underReview')) suppressed.underReview++;
    if (r.level in levels) levels[r.level]++;
  }
  const notes = (run.invocations?.[0]?.toolExecutionNotifications || [])
    .map((n) => ({ lane: String(n.descriptor?.id || ''), level: n.level, text: String(n.message?.text || '') }));
  return {
    state: 'ok', results: run.results.length, levels, suppressed,
    pipeline: run.properties?.commitwork?.pipeline || null,
    unmeasured: notes.filter((n) => n.level === 'warning'),
    reduced: notes.filter((n) => n.level !== 'warning'),
    undetermined: (run.properties?.commitwork?.undetermined || []).length,
  };
}

/** Whether the step fails, and why. Exit 1 and 2 of `commitwork run` always fail it: neither is a finding. */
export function decide({ runExit, exportExit, sarif, failOn, failOnUnmeasured }) {
  const reasons = [];
  const warnings = [];
  if (runExit === 1) reasons.push('commitwork run exited 1: a lane failed to execute (its line in the run log names it)');
  else if (runExit === 2) reasons.push('commitwork run exited 2: it could not run (the error is in the run log)');
  else if (runExit !== 0) reasons.push(`commitwork run exited ${runExit}`);
  if (exportExit !== 0) reasons.push(`commitwork sarif exited ${exportExit}: the SARIF export failed`);
  if (sarif.state !== 'ok') {
    reasons.push(`no SARIF to judge (${sarif.state}${sarif.why ? `: ${sarif.why}` : ''})`);
    return { failed: true, reasons, warnings };
  }
  if (failOn !== 'none') {
    const n = Object.entries(sarif.levels).filter(([l]) => RANK[l] >= RANK[failOn]).reduce((s, [, c]) => s + c, 0);
    if (n) reasons.push(`${n} result(s) at level ${failOn} or above`);
  }
  if (sarif.unmeasured.length && failOnUnmeasured) reasons.push(`${sarif.unmeasured.length} lane(s) did not measure`);
  else for (const u of sarif.unmeasured) warnings.push(u.text);
  return { failed: reasons.length > 0, reasons, warnings };
}

// fact: a workflow command ends at a newline / escaping %, CR and LF keeps scanner text from opening a second command (expiry: never, prev: missing)
export const annotation = (kind, text) => `::${kind}::${String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;
const mdLine = (s) => String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');

/** The pipeline's part of the job summary: what each stage found, in one short list. */
function pipelineLines(p) {
  const st = p.stages || {};
  const out = ['Pipeline:', ''];
  if (st.parse) out.push(`- Parsed ${st.parse.files} file(s): ${st.parse.cached} from the cache, ${st.parse.parsed} lexed, ${st.parse.skipped} skipped (${mdLine(st.parse.scope)})`);
  if (st.site) out.push(`- Site: ${st.site.nodes} node(s), ${st.site.routes} route(s), ${st.site.entries} entry point(s)`);
  if (st.chains && st.chains.ran) out.push(`- Findings: ${st.chains.findings}, of which ${st.chains.chained} chain more than one node and ${st.chains.reachableFromEntry} are reachable from an entry point`);
  if (st.map && st.map.ran) out.push(`- Mapped to a CW class: ${st.map.cw}; to a CWE: ${st.map.cwe}; unmapped: ${st.map.unmapped}`);
  if (st.remediation && st.remediation.ran) out.push(`- Remediation rule suggested: ${st.remediation.suggested}; no rule: ${st.remediation.noRule}`);
  if (p.dismissals) out.push(`- Dismissals: ${mdLine(p.dismissals.state)}, ${p.dismissals.applied} applied, ${p.dismissals.expired} expired`);
  if (p.exclusions) out.push(`- Exclusion markers: ${p.exclusions.honoured} honoured, ${p.exclusions.underReview} under review, ${p.exclusions.added} added in this change, ${p.exclusions.refused} refused`);
  return out;
}

export function renderSummary({ sarif, decision, runExit, failOn }) {
  const lines = ['### commitwork', ''];
  if (sarif.state === 'ok') {
    const { error, warning, note } = sarif.levels;
    lines.push('| | |', '|---|---|',
      `| Results | ${sarif.results} (${error} error, ${warning} warning, ${note} note) |`,
      `| Lanes that did not measure | ${sarif.unmeasured.length} |`,
      `| Lanes with reduced coverage | ${sarif.reduced.length} |`,
      `| Undetermined, not counted as results | ${sarif.undetermined} |`,
      `| \`commitwork run\` exit | ${runExit} |`, '');
    if (sarif.suppressed && (sarif.suppressed.accepted || sarif.suppressed.underReview)) {
      lines.splice(lines.length - 1, 0, `| Excluded or dismissed, not counted | ${sarif.suppressed.accepted} |`,
        `| Excluded in this change, still counted until it merges | ${sarif.suppressed.underReview} |`);
    }
    if (sarif.pipeline) lines.push(...pipelineLines(sarif.pipeline), '');
    if (sarif.unmeasured.length) lines.push('Did not measure, so neither clean nor a finding:', '', ...sarif.unmeasured.map((u) => `- ${mdLine(u.text)}`), '');
  } else lines.push(`No SARIF to report (${sarif.state}). \`commitwork run\` exited ${runExit}.`, '');
  lines.push(decision.failed ? `The step fails (fail-on: ${failOn}):` : `The step does not fail (fail-on: ${failOn}).`);
  if (decision.failed) lines.push('', ...decision.reasons.map((r) => `- ${mdLine(r)}`));
  return `${lines.join('\n')}\n`;
}

/** The `report` mode: outputs, summary and annotations, from the files and statuses the run left. */
export function report({ sarifPath, runExit, exportExit, failOn, failOnUnmeasured, env = process.env, log = console.log }) {
  const sarif = readSarifSummary(sarifPath);
  const decision = decide({ runExit, exportExit, sarif, failOn, failOnUnmeasured });
  const ok = sarif.state === 'ok';
  const outputs = {
    sarif: ok ? sarifPath : '',
    results: ok ? sarif.results : '',
    unmeasured: ok ? sarif.unmeasured.length : '',
    failed: decision.failed ? 'true' : 'false',
  };
  for (const w of decision.warnings) log(annotation('warning', `commitwork: ${w}`));
  for (const r of decision.reasons) log(annotation('error', `commitwork: ${r}`));
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, renderSummary({ sarif, decision, runExit, failOn }));
  return { sarif, decision, outputs };
}

const usage = (msg) => { console.error(`github-action: ${msg}`); process.exit(2); };
const exitStatus = (s) => (/^\d{1,3}$/.test(s || '') ? Number(s) : usage(`an exit status must be a number, got ${JSON.stringify(s)}`));

if (isMainModule(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'tools') {
    if (args.length !== 1 && args.length !== 2) usage('tools takes one check or group, and optionally the repository');
    const { tools, missing, gated } = await laneTools(args[0], args[1] || null);
    if (missing.length) console.error(`github-action: not in the install catalogue, so not installed here: ${missing.join(', ')}`);
    for (const g of gated) console.error(`github-action: ${g.lane} cannot run on this repository (${g.why}), so its scanner is not installed for it`);
    console.log(tools.join(','));
  } else if (mode === 'pipeline') {
    if (args.length !== 6) usage('pipeline takes <sarif> <report dir> <repo> <base commit|-> <cache dir|-> <dismissals file>');
    const [sarifPath, reportDir, repo, base, cacheDir, dismissals] = args;
    // A pipeline that cannot run leaves the SARIF as the baseline wrote it: every result still counts.
    try {
      const { runPipelineFiles } = await import('./action-pipeline.mjs');
      const r = runPipelineFiles({ sarifPath, reportDir, repo, base: base === '-' ? null : base === 'unavailable' ? false : base, cacheDir: cacheDir === '-' ? null : cacheDir, dismissals });
      const p = r.stages.parse;
      console.log(`commitwork: pipeline ran in ${r.totalCpuMs} ms of CPU; parsed ${p.files} file(s), ${p.cached} from the cache (${p.cache})`);
      if (r.dismissals && r.dismissals.why && r.dismissals.state !== 'absent') console.log(annotation('warning', `commitwork: dismissals not applied: ${r.dismissals.why}`));
      for (const x of r.exclusions.refused.slice(0, 20)) console.log(annotation('warning', `commitwork: ${x.file}:${x.line}: exclusion marker refused: ${x.why}`));
      for (const x of r.exclusions.added.slice(0, 20)) console.log(annotation('notice', `commitwork: ${x.file}:${x.line}: this change adds an exclusion (${x.reason}); results it covers still count until it merges`));
    } catch (e) {
      console.log(annotation('warning', `commitwork: the pipeline did not run (${String(e && e.message || e).split('\n')[0]}); the SARIF is the baseline's, unenriched`));
    }
  } else if (mode === 'report') {
    if (args.length !== 5) usage('report takes <sarif> <run exit> <export exit> <fail-on> <fail-on-unmeasured>');
    const [sarifPath, runExit, exportExit, failOn, unmeasured] = args;
    if (!FAIL_ON.includes(failOn)) usage(`fail-on must be one of ${FAIL_ON.join(', ')}`);
    if (unmeasured !== 'true' && unmeasured !== 'false') usage('fail-on-unmeasured must be true or false');
    report({ sarifPath, runExit: exitStatus(runExit), exportExit: exitStatus(exportExit), failOn, failOnUnmeasured: unmeasured === 'true' });
  } else if (mode === 'review' || mode === 'post') {
    const { review, post, REVIEW_LEVELS, REVIEW_SCOPES, MAX_COMMENTS_CEILING } = await import('./github-pr-review.mjs');
    const settings = (minLevel, max, scope) => {
      if (!REVIEW_LEVELS.includes(minLevel)) usage(`review level must be one of ${REVIEW_LEVELS.join(', ')}`);
      if (!REVIEW_SCOPES.includes(scope)) usage(`review scope must be one of ${REVIEW_SCOPES.join(', ')}`);
      if (!/^\d{1,2}$/.test(max) || Number(max) > MAX_COMMENTS_CEILING) usage(`max comments must be 0 to ${MAX_COMMENTS_CEILING}`);
      return { minLevel, maxComments: Number(max), scope };
    };
    if (mode === 'review') {
      if (args.length !== 8) usage('review takes <sarif> <prefix> <checkout sha> <level> <max comments> <scope> <post|handoff> <hand-off path>');
      const [sarifPath, prefix, checkoutSha, minLevel, max, scope, how, handoffPath] = args;
      const s = settings(minLevel, max, scope);
      if (how !== 'post' && how !== 'handoff') usage('the review mode must be post or handoff');
      if (prefix.startsWith('/') || prefix.split('/').some((p) => p === '..')) usage('prefix must be a path inside the repository');
      await review({ sarifPath, prefix: prefix.replace(/\/+$/, ''), checkoutSha, ...s, handoff: how === 'handoff', handoffPath });
    } else {
      if (args.length !== 5) usage('post takes <sarif> <hand-off file> <level> <max comments> <scope>');
      const [sarifPath, handoffPath, minLevel, max, scope] = args;
      await post({ sarifPath, handoffPath, ...settings(minLevel, max, scope) });
    }
  } else usage(`unknown mode ${JSON.stringify(mode)} (tools, pipeline, report, review, post)`);
}
