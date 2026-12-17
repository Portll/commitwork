// monitor/extractors/supply-chain.mjs — the dependency and package-integrity lanes (Socket aside).
//
// Every reader here answers a question about what a project PULLS IN rather than what it wrote:
//   - advisories: trivy (depsJvm), OSV's MAL- records (maliciousPackages), govulncheck (depsGo,
//     where reachability is the point), retire.js (depsRetire, identity by file content);
//   - second opinions on OSV's own universe, non-additive by design: cargo-audit (depsRustAudit)
//     and bundler-audit (depsBundlerAudit), and dep-scan (depsReachability), which adjudicates;
//   - integrity and heuristics: the Gradle wrapper fetch path (gradleWrapper), GuardDog
//     (supplyChainHeuristic), which reads through ./sarif.mjs, and dependency content
//     (depsContent): install hooks, lockfile integrity, installed-vs-locked drift;
//   - WordPress, the one platform read specifically: core and plugins against wordpress.org's
//     checksums (wpIntegrity) and core, plugin and theme versions against advisories (wpAdvisories).
// Socket reads its own artifact vocabulary and has its own module, ./socket.mjs.
//
// Keep this function order: comments refer to neighbours by position.
// monitor/extractors.mjs re-exports every public name here.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeParseFile } from '../safe-parse.mjs';
import { readSarif, ruleIndex, ruleTitle, ruleTitleText } from '../sarif-read.mjs';
import { packageFromOsvMessage } from '../../lib/osv-message.mjs';
import { classifyPath } from '../fixture-paths.mjs'; // a test corpus is a different population, not a cleaner one
import { classify as classifyReach, NOTE as REACH_NOTE } from '../advisory-reach.mjs'; // a name collision is not an installed package
import { _zero, _emptyArtifact, _detailFor, _titled, _ecosystemOf, capMessage, _wtBucket, _setAsideWorktree, _worktreesOf } from './core.mjs';
import { _sarifCounts } from './sarif.mjs';
import { rethrowIfBug, rethrowIfBugParsing } from '../../bin/rethrow.mjs';

// cargo-audit's parser, written against REAL output (a 719-dependency Rust workspace). SEVERITY IS
// NOT MINTED: RustSec publishes CVSS VECTORS, not scores, so
// every advisory counts in `undetermined` — outside crit/high/med/low — with the vector preserved
// on its row. The lane is non-additive 'duplicate' (same advisory universe as deps-osv via the
// RustSec→OSV import); its published value is DISAGREEMENT with the osv row for the same crate.
// Warnings (unmaintained / unsound / yanked) are counted in `warned`, never folded into total.
export function _cargoAuditCounts(dir, file) {
  const p = join(dir, file);
  if (!existsSync(p)) return null;          // absent is absent — the lane did not produce
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let exit = 0;
  try { exit = parseInt(readFileSync(`${p}.exit`, 'utf8').trim(), 10) || 0; } catch { /* no sidecar: vintage artifact */ }
  let j; try { j = JSON.parse(raw); } catch {
    return { ..._zero(), ran: true, ...(exit > 1 ? { toolfailed: true } : { unparseable: true }) };
  }
  const v = j && j.vulnerabilities;
  if (!v || typeof v !== 'object' || !('count' in v)) return { ..._zero(), ran: true, unparseable: true };
  const c = { ..._zero(), ran: true };
  const rows = [];
  const titles = new Map();
  for (const item of Array.isArray(v.list) ? v.list : []) {
    const a = (item && item.advisory) || {};
    const pkg = (item && item.package) || {};
    c.total++;
    rows.push({
      rule: String(a.id || 'RUSTSEC'),
      package: String(a.package || pkg.name || ''),
      version: String(pkg.version || ''),
      sev: '',                              // undetermined by design — the vector is not a score
      message: capMessage(`${a.title || ''}${a.cvss ? ` [${a.cvss}]` : ''}${item && item.versions && Array.isArray(item.versions.patched) && item.versions.patched.length ? ` — patched: ${item.versions.patched.join(', ')}` : ''}`),
    });
    _advisoryTitle(titles, a.id, a.title);
  }
  c.undetermined = c.total;
  const w = j.warnings;
  if (w && typeof w === 'object') {
    c.warned = Object.values(w).reduce((n, arr) => n + (Array.isArray(arr) ? arr.length : 0), 0);
  }
  return { ...c, ..._detailFor('depsRustAudit', rows), ..._titled(titles) };
}
// An advisory's `title` is the advisory database's own, one per id, so it titles the rule both
// audit lanes key on. No title without an id: a row keyed on a placeholder is not that advisory.
function _advisoryTitle(titles, id, title) {
  const rule = typeof id === 'string' ? id : '';
  if (!rule || titles.has(rule) || typeof title !== 'string') return;
  const t = ruleTitleText(title, rule);
  if (t) titles.set(rule, t);
}
// bundler-audit's parser, written against a REAL run (0.9.3, a 2-gem fixture Gemfile.lock via
// ruby-advisory-db). Same shape as cargo-audit's lane above and the
// same reason it is `duplicate`: OSV already reads Gemfile.lock for the same advisory universe (OSV
// imports the Ruby advisory DB the way it imports RustSec), so this is the second opinion, not
// additive coverage. Unlike RustSec's cargo-audit, `criticality` IS a real bucket here
// (low/medium/high/critical), not a bare CVSS vector — but it can be null, and a null criticality
// is undetermined, never defaulted to a guessed bucket.
export function _bundlerAuditCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let j; try { j = safeParseFile(p); } catch { return null; }
  if (!j || !Array.isArray(j.results)) return { ..._zero(), ran: true, unparseable: true };
  const map = { low: 'low', medium: 'med', high: 'high', critical: 'crit' };
  const c = { ..._zero(), ran: true };
  const rows = [];
  const titles = new Map();
  for (const r of j.results) {
    // insecure_source / unpatched_ruby are declared by bundler-audit's own docs but not exercised
    // by the fixture run — parsed only when a real one is observed (absent is absent; a shape
    // nobody has seen is never read as zero).
    if (r.type !== 'unpatched_gem') continue;
    const adv = r.advisory || {}; const gem = r.gem || {};
    const b = map[String(adv.criticality || '').toLowerCase()];
    if (b) c[b]++; else c.undetermined = (c.undetermined || 0) + 1;
    c.total++;
    const patched = Array.isArray(adv.patched_versions) && adv.patched_versions.length
      ? ` — patched: ${adv.patched_versions.join(', ')}` : '';
    rows.push({
      rule: String(adv.id || ''), package: String(gem.name || ''), version: String(gem.version || ''),
      sev: b || '', message: capMessage(`${String(adv.title || '')}${patched}`),
    });
    _advisoryTitle(titles, adv.id, adv.title);
  }
  return { ...c, ..._detailFor('depsBundlerAudit', rows), ..._titled(titles) };
}
export function _trivyCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let j; try { j = safeParseFile(p); } catch { return null; }
  const c = { ..._zero(), ran: true }, map = { CRITICAL: 'crit', HIGH: 'high', MEDIUM: 'med', LOW: 'low' };
  const rows = [];
  for (const res of j.Results || []) for (const v of res.Vulnerabilities || []) {
    const b = map[(v.Severity || '').toUpperCase()]; if (!b) continue;
    c[b]++; c.total++;
    rows.push({ id: v.VulnerabilityID, package: v.PkgName, version: v.InstalledVersion, sev: b, fixed: v.FixedVersion });
  }
  return { ...c, ..._detailFor('depsJvm', rows) };
}
// MAL- advisories (the OpenSSF malicious-packages feed, ingested by osv.dev) ride in on osv.sarif
// ALONGSIDE ordinary CVEs. Counting only those states "malicious packages" as a number that CVE
// volume cannot dilute — one worm among hundreds of CVEs is not a rounding error. Every hit is `crit`:
// a confirmed-malicious package has no severity gradient. osv-scanner groups aliases, so the MAL id
// is often not the primary ruleId; it is matched wherever it appears (see bin/commitwork.mjs).
// Returns null when the artifact is ABSENT so the ran/skipped/noscan join reports the void
// rather than a zero.
const _MAL_ID = /\bMAL-\d{4}-\d+\b/;
export function _malCounts(dir, file) {
  // Same typed-state mapping as _sarifCounts
  const r = readSarif(join(dir, file));
  if (r.state === 'absent' || r.state === 'unreadable') return null;
  if (r.state === 'empty') return { ..._emptyArtifact(join(dir, file)), emptyArtifact: true };
  if (r.state === 'unparseable') return { ..._zero(), ran: true, unparseable: true };
  if (r.state === 'never-ran') return { ..._zero(), ran: true, neverran: true };
  if (r.state === 'tool-failed') return { ..._zero(), ran: true, toolfailed: true };
  const c = { ..._zero(), ran: true };
  const rows = [];
  const fx = { crit: 0, total: 0, byPattern: {}, rows: [] };
  const un = { total: 0, byCode: {}, rows: [] };
  for (const run of r.runs) {
    const rules = ruleIndex(run);
    for (const res of run.results) {
      const rule = rules[res.ruleId] || {};
      const msg = (res.message && res.message.text) || '';
      const hay = [res.ruleId, rule.id,
        rule.shortDescription && rule.shortDescription.text, rule.fullDescription && rule.fullDescription.text,
        msg].filter((s) => typeof s === 'string').join('\n');
      const mal = hay.match(_MAL_ID);
      if (!mal) continue;
      const pm = packageFromOsvMessage(msg);
      const loc = res.locations && res.locations[0] && res.locations[0].physicalLocation;
      // A confirmed-malicious package inside a TEST FIXTURE is a different claim from one in the
      // dependency tree: a dependency updater's fixtures can keep a real worm deliberately, to prove
      // the updater removes it. Counted apart, never dropped — the SARIF is intact and the row keeps
      // its identity, because a worm that reaches a fixture directory is still something an
      // operator may want to look at.
      const fcls = classifyPath((loc && loc.artifactLocation && loc.artifactLocation.uri) || '');
      if (fcls.fixture) {
        fx.crit++; fx.total++;
        fx.byPattern[fcls.pattern] = (fx.byPattern[fcls.pattern] || 0) + 1;
        fx.rows.push({ id: mal[0], package: pm ? pm.name : '', version: pm ? pm.version : '', pattern: fcls.pattern });
        continue;
      }
      const uri = (loc && loc.artifactLocation && loc.artifactLocation.uri) || '';
      const version = pm ? pm.version : '';
      // Fixture FIRST, then reachability: which population a row describes is the stronger
      // statement, and a fixture row is set aside whether or not the advisory reaches it.
      // A MAL- advisory with `introduced: 0` matches every version of a NAME, so a collision
      // publishes a critical about a package the repo never installed. Counted apart under
      // `undetermined`, never dropped, and never restated as safe. See advisory-reach.mjs.
      const reach = classifyReach({ id: mal[0], version, path: uri });
      if (!reach.reachable) {
        un.total++;
        un.byCode[reach.code] = (un.byCode[reach.code] || 0) + 1;
        un.rows.push({ id: mal[0], package: pm ? pm.name : '', version, ecosystem: _ecosystemOf(uri),
          unknown: true, unknownReason: reach.unknownReason,
          code: reach.code, reason: reach.reason, claimedSeverity: 'crit' });
        continue;
      }
      c.crit++; c.total++;
      rows.push({ id: mal[0], package: pm ? pm.name : '', version,
        ecosystem: _ecosystemOf(uri),
        advisory: `https://osv.dev/vulnerability/${mal[0]}` });
    }
  }
  const out = { ...c, ..._detailFor('maliciousPackages', rows) };
  if (fx.total) {
    out.fixtures = { ...fx, of: fx.total + c.total, note: `${fx.total} of ${fx.total + c.total} malicious-package hits are under a test-fixture path and are excluded from these counts. Each is listed in fixtures.rows and remains in the SARIF artifact. Set CW_FIXTURE_PATHS=off to count them.` };
  }
  if (un.total) {
    out.undetermined = un.total;
    out.undeterminedDetail = { ...un, of: un.total + c.total, note: REACH_NOTE };
  }
  return out;
}
// govulncheck emits JSON-lines of `{osv:…}` (an advisory definition) and `{finding:…}` (this module
// is affected). REACHABILITY IS THE WHOLE POINT of preferring it over OSV/grype, so it is preserved
// in the severity rather than flattened: a finding whose trace names a `function` is a proven call
// path (`high`); a module-level trace means govulncheck could not prove the vulnerable package is
// imported (`med` — present, unproven, frequently already mitigated). Counting both as one number
// would throw away the only thing this scanner knows that the others do not.
//
// govulncheck emits ONE finding per trace, so the same advisory arrives several times; findings are
// deduped by (osv id, reachable) so the count is advisories-at-a-reachability, not trace rows.
export function _govulnCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  const seen = new Set();
  const c = { ..._zero(), ran: true };
  const rows = [];
  // govulncheck -format json is a stream of concatenated objects, pretty-printed across lines —
  // NOT one object per line. Split on the top-level brace boundary the encoder emits.
  const chunks = raw.split(/\n(?=\{)/);
  for (const chunk of chunks) {
    const t = chunk.trim(); if (!t) continue;
    let o; try { o = JSON.parse(t); } catch { continue; }
    const f = o && o.finding; if (!f || !f.osv) continue;
    const reachable = (f.trace || []).some((e) => e && e.function);
    const key = `${f.osv} ${reachable ? 'R' : 'M'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (reachable) c.high++; else c.med++;
    c.total++;
    // REACHABILITY IS A TYPED FIELD, not a phrase in a sentence. Two engines emitting the word
    // "reachable" in free text make two very different claims look identical: govulncheck's is a path from the
    // Go compiler's own call graph, dep-scan's is a static slice over an intermediate representation.
    // `prover` and `proofKind` say WHOSE proof and WHAT KIND, so a consumer can weigh them
    // differently instead of matching on a string.
    //
    // `unproven` is deliberately NOT `unreachable`. govulncheck does not assert that a symbol cannot
    // be reached; it reports that it did not show a path, and the stronger word would overstate it.
    rows.push({ id: f.osv, package: (f.trace && f.trace[0] && f.trace[0].module) || '', sev: reachable ? 'high' : 'med',
      reachability: reachable ? 'reachable' : 'unproven',
      prover: 'govulncheck',
      proofKind: reachable ? 'compiler-callgraph' : 'none',
      message: reachable
        ? 'REACHABLE — govulncheck traced a call path to the vulnerable symbol'
        : 'present, unproven — the module is imported but no call path to the vulnerable symbol was shown' });
  }
  return { ...c, ..._detailFor('depsGo', rows) };
}

// bin/gradle-wrapper-verify.mjs — the wrapper FETCH PATH, checked without running anything.
//
// `applicable:false` is a repo with no Gradle wrapper, which is nothing-to-scan rather than a void:
// nosrc, the same state a deps lane uses for a repo with no manifest. A repo that HAS a wrapper and
// could not be read reports its findings instead, because "unreadable" is a finding here.
export function _gradleWrapperCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let j; try { j = JSON.parse(raw); } catch { return { ..._zero(), ran: true, unparseable: true }; }
  if (!j || typeof j !== 'object') return { ..._zero(), ran: true, unparseable: true };
  if (j.ran !== true) return { ..._zero(), ran: true, nosrc: true, reason: j.reason || null };
  if (j.applicable === false) return { ..._zero(), ran: true, nosrc: true, reason: j.reason || 'no Gradle wrapper in this repo' };

  const c = { ..._zero(), ran: true };
  const rows = [];
  for (const f of (Array.isArray(j.findings) ? j.findings : [])) {
    const sev = String(f && f.sev || '').toLowerCase();
    if (sev in c) c[sev] += 1;
    c.total += 1;
    rows.push({ rule: f && f.rule, sev, message: f && f.message });
  }
  // The scope disclaimer travels with the counts, not just in the tool's own file. This lane
  // verifies where the toolchain is fetched from and what the committed binaries are; it does NOT
  // establish that running the wrapper is safe, and a zero here must not be read as saying so.
  if (j.scope) c.scope = j.scope;
  if (Array.isArray(j.doesNotCover)) c.doesNotCover = j.doesNotCover;
  if (j.declaredVersion) c.declaredVersion = j.declaredVersion;
  // Published for cross-repo comparison: these artifacts are GENERATED by Gradle, so two repos on
  // one version should agree, and disagreement is the only shape a substitution can take.
  if (j.jarSha256) c.jarSha256 = j.jarSha256;
  if (j.gradlewSha256) c.gradlewSha256 = j.gradlewSha256;
  if (j.checksumCheck) c.checksumCheck = j.checksumCheck;
  return { ...c, ..._detailFor('gradleWrapper', rows) };
}

// OWASP dep-scan — the only lane that ADJUDICATES a dependency finding rather than reporting its
// existence. bin/depscan-scan.sh writes the summary; the CycloneDX VDR beside it carries the rows.
//
// EXCLUDED FROM THE SEVERITY SUM, for the reason maliciousPackages is (see TOTALS_EXCLUDE): its CVE
// list is drawn from the same advisory data parseOsv already counted, so adding it would double-
// count the CVE lane rather than extend it. What this lane contributes is the SECOND OPINION —
// whether a path to the vulnerable symbol was adjudicated — and that is not a number to sum.
//
// "NOT PRODUCED" IS NOT "NOTHING REACHABLE". dep-scan's `in_triage` is its DEFAULT analysis state,
// and its slicer writes nothing at all on a tree with no installed dependencies, so nearly every
// finding can read in_triage with *-usages.slices.json empty: zero adjudications, from an analyser
// that never ran. Publishing that as "0 reachable" would be a strong false-clean, so the producer's
// `reachability.state` is carried
// through verbatim and a not-produced run yields NO reachability counts at all.
export function _depscanCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let j; try { j = JSON.parse(raw); } catch { return { ..._zero(), ran: true, unparseable: true }; }
  if (!j || typeof j !== 'object') return { ..._zero(), ran: true, unparseable: true };
  if (j.ran !== true) return { ..._zero(), ran: true, nosrc: true, reason: j.reason || null };

  const k = j.counts || {};
  const reach = j.reachability || {};
  const produced = reach.state === 'analysed';
  const c = {
    ..._zero(), ran: true,
    crit: Number(k.crit) || 0, high: Number(k.high) || 0, med: Number(k.med) || 0, low: Number(k.low) || 0,
    total: Number(k.total) || 0,
    components: Number(k.components) || null,
    // The isolation the scan ran under is part of the result: a network-severed run cannot resolve
    // transitives, and a reader who does not know that will read a short list as a clean one.
    sandbox: j.sandbox || null,
    coverage: j.coverage || null,
    // The database's build date bounds which advisories a finding OR an absence can reflect;
    // carried whole so the reader sees builtAt (the bound) and pulledAt (the policy) apart.
    vdb: j.vdb && typeof j.vdb === 'object' ? j.vdb : { builtAt: null, pulledAt: null, bound: 'database build date unrecorded (receipt predates the vdb field) — the temporal bound of this result is unknown' },
    reachabilityState: reach.state || 'unknown',
    // Counts ONLY when the analyser actually produced slices. Absent — not zero — otherwise.
    ...(produced ? { reachable: Number(reach.exploitable) || 0, notAdjudicated: Number(reach.notAdjudicated) || 0 }
      : { reachabilityReason: reach.reason || 'the reachability analyser produced no output — there is no answer here, not an answer of none' }),
  };

  const rows = [];
  const vdrs = Array.isArray(j.detail) ? j.detail : (j.detail ? [String(j.detail)] : []);
  const map = { critical: 'crit', high: 'high', medium: 'med', low: 'low' };
  for (const name of vdrs) {
    if (!name || String(name).includes('/')) continue;      // a path is not a sibling filename
    if (!/\.vdr\.json$/i.test(name)) continue;              // the SBOMs beside it are inventory, not findings
    const dp = join(dir, name);
    if (!existsSync(dp)) continue;
    let d; try { d = safeParseFile(dp); } catch { continue; }
    for (const v of (Array.isArray(d.vulnerabilities) ? d.vulnerabilities : [])) {
      const purl = ((v.affects || [])[0] || {}).ref || '';
      const state = String((v.analysis && v.analysis.state) || '').toLowerCase();
      rows.push({
        id: v.id || '',
        package: purl,
        sev: map[String(((v.ratings || [])[0] || {}).severity || '').toLowerCase()] || 'unknown',
        // The word is chosen deliberately: `exploitable` is dep-scan's only adjudication, and
        // everything else — in_triage included — is `unadjudicated`, never `unreachable`.
        reachability: state === 'exploitable' ? 'exploitable' : 'unadjudicated',
        // WHOSE proof and WHAT KIND, as on govulncheck rows: an atom static slice, not the Go call graph.
        prover: 'atom',
        proofKind: state === 'exploitable' ? 'static-slice' : 'none',
        insight: ((v.properties || []).find((x) => x.name === 'depscan:insights') || {}).value || '',
      });
    }
  }
  return { ...c, ..._detailFor('depsReachability', rows) };
}

// GuardDog (heuristic supply-chain): SARIF results whose signal lives in ruleId + message.text.
// GuardDog's SARIF declares no structured package field, so package@version is recovered from the
// message when the text carries one and stays '' otherwise — the rule + message are the payload
// either way, and '' is honest, never a guess.
// The title is the rule's own description (ruleTitle in ../sarif-read.mjs). GuardDog's short
// description restates the id, so it is the first sentence of the full one; the message never is.
export function _guarddogCounts(dir, file) {
  const rows = [];
  const titles = new Map();
  const c = _sarifCounts(dir, file, (res, rule) => {
    const id = String(res.ruleId || (rule && rule.id) || '');
    const title = id && !titles.has(id) ? ruleTitle(rule) : null;
    if (title) titles.set(id, title);
    const msg = String((res.message && res.message.text) || '').trim();
    // THREE forms, and the third is the one GuardDog actually writes: its messages open
    // `On package: <name> version: <ver>`, which neither `name@version` pattern matches. The two
    // `@`-forms stay: an artifact from a different GuardDog version must not start parsing as empty
    // because the shape it uses is no longer the one being looked for first.
    const pm = msg.match(/'(@?[^'\s]+)@([^'\s]+)'/)
      || msg.match(/(?:^|\s)(@?[\w.-]+(?:\/[\w.-]+)?)@(\d[\w.+-]*)/)
      || msg.match(/\bpackage:\s*(\S+)\s+version:\s*(\S+)/i);
    rows.push({ rule: String(res.ruleId || (rule && rule.id) || ''), package: pm ? pm[1] : '',
      version: pm ? pm[2] : '', message: capMessage(msg) });
  });
  if (!c || c.nosrc || c.unparseable || c.norules || c.neverran || c.toolfailed) return c; // absent, or a husk with nothing to detail

  // ── CAPABILITY IS NOT A VERDICT ────────────────────────────────────────────────────────────────
  // GuardDog emits two families under one SARIF. `threat-*` (plus metadata_mismatch, typosquatting,
  // bundled_binary, provenance_regression) are ADJUDICATIONS: this package did something bad.
  // `capability-*` is DESCRIPTION: this package can open a socket, spawn a process, read a file.
  // Almost every real package can.
  //
  // capability-* rows are most of the lane and fire on ordinary packages such as
  // @fortawesome/fontawesome-free (capability-network-outbound). Publishing those at `med` would be
  // a descriptive signal wearing a verdict's clothes.
  //
  // So capability rows keep their DETAIL — they are genuine context about a package, and deleting
  // them would lose real information — and lose their SEVERITY. They are counted under `capability`,
  // outside crit/high/med/low, and the verdict rows keep the lane's counts to themselves.
  const VERDICT = /^(threat-|metadata_mismatch|typosquatting|bundled_binary|provenance_regression|potentially_compromised_email_domain)/i;
  const isCapability = (r) => /^capability-/i.test(String(r.rule || ''));
  const capability = rows.filter(isCapability).length;
  if (capability) {
    // The producer counted every row; what changes is how many we are willing to call findings.
    // Both numbers travel — a reader needs to see that the lane is mostly description.
    const drop = Math.min(capability, Number(c.med) || 0);
    c.med = Math.max(0, (Number(c.med) || 0) - drop);
    c.total = Math.max(0, (Number(c.total) || 0) - capability);
    c.capability = capability;
    c.verdicts = rows.filter((r) => VERDICT.test(String(r.rule || ''))).length;
  }
  // No per-row `kind`: the rule prefix already determines the family, and declaring it as a field
  // would put one fact in two columns. The split that matters is in the counts above.
  return { ...c, ..._detailFor('supplyChainHeuristic', rows), ..._titled(titles) };
}

// retire.js identifies a library BY THE CONTENT OF A FILE, which is why this is not the same
// evidence as deps-osv / npm-audit even though all three walk a node_modules tree. Those answer
// "what does the lockfile DECLARE"; retire answers "what library is actually IN this file".
//
// The gap that makes it worth its own category: a library bundled inside another package's dist
// file (quill inside react-quill/dist/react-quill.js, say) is named by no manifest, so every
// manifest-gated lane is structurally blind to it.
//
// KNOWN LIMIT, stated because a category that overclaims is worse than none: retire's database is
// curated, so absence is not proof: a large, years-old vendored three.min.js can return zero
// entries. A vendored asset retire does not know remains uncovered by EVERY lane, and this category
// reading `ran: true` does not cover it.
export function _retireDetail(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let j; try { j = safeParseFile(p); } catch { return null; }
  // A husk is not a clean scan. `{data: []}` IS a clean scan — retire lists only vulnerable files —
  // so the two are distinguished here rather than both collapsing to zeroes.
  if (!Array.isArray(j.data)) return null;
  const c = { ..._zero(), ran: true };
  const map = { critical: 'crit', high: 'high', medium: 'med', low: 'low' };
  const rows = [];
  for (const f of j.data) for (const r of f.results || []) for (const v of r.vulnerabilities || []) {
    const b = map[String(v.severity || '').toLowerCase()]; if (!b) continue;
    c[b]++; c.total++;
    const ids = v.identifiers || {};
    // retire reports an ABSOLUTE path on the scanning machine. Trimming to the node_modules segment
    // (or the last two segments) keeps the row's meaning — WHICH bundle the library was found in —
    // without publishing the operator's home directory into an artifact the panel serves.
    const abs = String(f.file || '');
    const nm = abs.indexOf('/node_modules/');
    const rel = nm >= 0 ? abs.slice(nm + 1) : abs.split('/').slice(-2).join('/');
    rows.push({
      component: String(r.component || ''),
      version: String(r.version || ''),
      id: String((Array.isArray(ids.CVE) && ids.CVE[0]) || ids.githubID || ids.issue || ''),
      sev: b,
      file: rel,
      message: capMessage(String(ids.summary || '')),
    });
  }
  return { ...c, ..._detailFor('depsRetire', rows) };
}

// bin/deps-content.mjs — dependency CONTENT: install hooks that fetch or exec, lockfile integrity,
// installed-vs-locked drift. Severity is per rule and read from the row; a row with no legal sev
// is counted under `undetermined` rather than given one. filesScanned === 0 is a void, and the
// scanner says which kind: noLockfile (absent, exit 0) or couldNotRun (unparseable / v1, exit 2).
export function _depsContentCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let j; try { j = JSON.parse(raw); } catch { return { ..._zero(), ran: true, unparseable: true }; }
  if (!j || typeof j !== 'object' || j.tool !== 'deps-content' || !j.summary || !Array.isArray(j.findings)) {
    return { ..._zero(), ran: true, unparseable: true };
  }
  const scanned = Number(j.summary.filesScanned);
  if (!Number.isFinite(scanned) || scanned <= 0) {
    const v = { ..._zero(), ran: true, nosrc: true };
    if (j.summary.couldNotRun) v.couldNotRun = String(j.summary.couldNotRun).slice(0, 240);
    else if (j.summary.noLockfile) v.noLockfile = true;
    return v;
  }
  const c = { ..._zero(), ran: true, filesScanned: scanned };
  const byRule = {};
  const rows = [];
  let undetermined = 0;
  const wt = _wtBucket();
  for (const f of j.findings) {
    if (!f || typeof f !== 'object') continue;
    const rule = String(f.rule || '');
    const sev = ['crit', 'high', 'med', 'low'].includes(f.sev) ? f.sev : '';
    const key = String(f.path || '');
    const i = key.lastIndexOf('node_modules/');
    const row = { rule, file: key, package: i >= 0 ? key.slice(i + 'node_modules/'.length) : key,
      sev, cwe: String(f.cwe || ''), message: capMessage(String(f.detail || '')) };
    if (_setAsideWorktree(wt, row)) continue;
    if (sev) { c[sev]++; c.total++; } else undetermined++;
    byRule[rule] = byRule[rule] || { count: 0, sev };
    byRule[rule].count++;
    rows.push(row);
  }
  if (undetermined) c.undetermined = undetermined;
  if (wt.total) c.worktrees = _worktreesOf(wt, c.total + undetermined + wt.total, file);
  c.byRule = byRule;
  return { ...c, ..._detailFor('depsContent', rows) };
}

// bin/malware-list.mjs — resolved npm/PyPI packages looked up in an operator-supplied malware list.
// Severity is per row; a row whose list reason the lane does not know has none and is counted under
// `undetermined`. filesScanned === 0 is a void and the scanner says which kind (noList, noLockfile,
// or couldNotRun when a list exists and could not be read). The lists the run was measured against
// ride along by path, entry count and SHA-256; a partial read keeps its rows and says so.
export function _malwareListCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let j; try { j = JSON.parse(raw); } catch { return { ..._zero(), ran: true, unparseable: true }; }
  if (!j || typeof j !== 'object' || j.tool !== 'malware-list' || !j.summary || !Array.isArray(j.findings)) {
    return { ..._zero(), ran: true, unparseable: true };
  }
  const lists = {};
  for (const eco of ['npm', 'pypi']) {
    const l = j.summary.lists && j.summary.lists[eco];
    if (l && typeof l === 'object') lists[eco] = { state: String(l.state || ''), entries: Number(l.entries) || 0, sha256: String(l.sha256 || '') };
  }
  const scanned = Number(j.summary.filesScanned);
  if (!Number.isFinite(scanned) || scanned <= 0) {
    const v = { ..._zero(), ran: true, nosrc: true, lists };
    if (j.summary.couldNotRun) v.couldNotRun = String(j.summary.couldNotRun).slice(0, 240);
    else if (j.summary.noList) v.noList = true;
    else if (j.summary.noLockfile) v.noLockfile = true;
    return v;
  }
  const c = { ..._zero(), ran: true, filesScanned: scanned, lists };
  const byRule = {};
  const rows = [];
  let undetermined = 0;
  const wt = _wtBucket();
  for (const f of j.findings) {
    if (!f || typeof f !== 'object') continue;
    const rule = String(f.rule || '');
    const sev = ['crit', 'high', 'med', 'low'].includes(f.sev) ? f.sev : '';
    const row = { rule, file: String(f.path || ''), ecosystem: String(f.ecosystem || ''), package: String(f.package || ''),
      version: String(f.version || ''), sev, cwe: String(f.cwe || ''), message: capMessage(String(f.detail || '')) };
    if (_setAsideWorktree(wt, row)) continue;
    if (sev) { c[sev]++; c.total++; } else undetermined++;
    byRule[rule] = byRule[rule] || { count: 0, sev };
    byRule[rule].count++;
    rows.push(row);
  }
  if (undetermined) c.undetermined = undetermined;
  if (wt.total) c.worktrees = _worktreesOf(wt, c.total + undetermined + wt.total, file);
  c.byRule = byRule;
  if (j.summary.partial === true) {
    const reasons = Array.isArray(j.summary.partialReasons) ? j.summary.partialReasons.map(String) : [];
    c.partial = { reasons: reasons.slice(0, 20), note: `${reasons.length} lockfile(s) were not checked; these counts are a floor.` };
  }
  return { ...c, ..._detailFor('depsMalwareList', rows) };
}

// bin/deps-exist.mjs — does each dependency the tree names exist in its public registry, at the
// version it uses. Severity is per row. What the lane could not ask (offline, a timeout, a 429, a
// registry it stopped asking) is carried as a count beside the rows, because an empty row set
// beside it is not a tree whose names all exist; filesScanned === 0 is a void with the lane's own
// reason, and a partial read keeps its rows and says the counts are a floor.
export function _depsExistCounts(dir, file) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch (e) { rethrowIfBug(e); return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let j; try { j = JSON.parse(raw); } catch (e) { rethrowIfBugParsing(e); return { ..._zero(), ran: true, unparseable: true }; }
  if (!j || typeof j !== 'object' || j.tool !== 'deps-exist' || !j.summary || !Array.isArray(j.findings)) {
    return { ..._zero(), ran: true, unparseable: true };
  }
  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  const unmeasured = count(j.summary.unmeasuredCount ?? (Array.isArray(j.summary.unmeasured) ? j.summary.unmeasured.length : 0));
  const notApplicable = count(j.summary.notApplicableCount);
  const scanned = Number(j.summary.filesScanned);
  if (!Number.isFinite(scanned) || scanned <= 0) {
    const v = { ..._zero(), ran: true, nosrc: true, unmeasured, notApplicable };
    if (typeof j.summary.voidReason === 'string' && j.summary.voidReason) v.voidReason = j.summary.voidReason.slice(0, 240);
    if (j.summary.noManifest) v.noManifest = true;
    return v;
  }
  const c = { ..._zero(), ran: true, filesScanned: scanned, unmeasured, notApplicable };
  const byRule = {};
  const rows = [];
  let undetermined = 0;
  const wt = _wtBucket();
  for (const f of j.findings) {
    if (!f || typeof f !== 'object') continue;
    const rule = String(f.rule || '');
    const sev = ['crit', 'high', 'med', 'low'].includes(f.sev) ? f.sev : '';
    const row = { rule, file: String(f.path || ''), ecosystem: String(f.ecosystem || ''), package: String(f.package || ''),
      version: String(f.version || ''), sev, cwe: String(f.cwe || ''), message: capMessage(String(f.detail || '')) };
    if (_setAsideWorktree(wt, row)) continue;
    if (sev) { c[sev]++; c.total++; } else undetermined++;
    byRule[rule] = byRule[rule] || { count: 0, sev };
    byRule[rule].count++;
    rows.push(row);
  }
  if (undetermined) c.undetermined = undetermined;
  if (wt.total) c.worktrees = _worktreesOf(wt, c.total + undetermined + wt.total, file);
  c.byRule = byRule;
  if (j.summary.partial === true) {
    const reasons = Array.isArray(j.summary.partialReasons) ? j.summary.partialReasons.map(String) : [];
    c.partial = { reasons: reasons.slice(0, 20), note: `${unmeasured} package(s) were not looked up; these counts are a floor.` };
  }
  return { ...c, ..._detailFor('depsExist', rows) };
}

// bin/wp-integrity.mjs (wpIntegrity) and bin/wp-advisories.mjs (wpAdvisories) — the WordPress core,
// plugins and themes a site pulls in from wordpress.org and its vendors: is each what was shipped,
// and does a published advisory name its version. Both carry what they could NOT measure in the
// artifact (unverifiable components, an absent core, components the advisory source does not know),
// and that is carried here as counts beside the rows, because an empty row set from either lane is
// not a clean site. A run that verified or looked up nothing is nosrc with its reason; a partial
// one keeps its rows and says the counts are a floor. Severity is read from the row; wp-advisories
// leaves it '' when no record is scored, and that is counted as undetermined, never minted.
function _wordpressCounts(dir, file, tool, key, rowOf, extras) {
  const p = join(dir, file); if (!existsSync(p)) return null;
  let raw; try { raw = readFileSync(p, 'utf8'); } catch { return null; }
  if (!raw.trim()) return _emptyArtifact(p);
  let j; try { j = JSON.parse(raw); } catch { return { ..._zero(), ran: true, unparseable: true }; }
  if (!j || typeof j !== 'object' || j.tool !== tool || !j.summary || !Array.isArray(j.findings)) {
    return { ..._zero(), ran: true, unparseable: true };
  }
  const s = j.summary;
  const why = typeof s.voidReason === 'string' && s.voidReason.trim() ? { nosrcReason: s.voidReason.trim().slice(0, 240) } : {};
  const scanned = Number(s.filesScanned);
  if (!Number.isFinite(scanned) || scanned <= 0 || (why.nosrcReason && !j.findings.length)) return { ..._zero(), ran: true, nosrc: true, ...why };
  const c = { ..._zero(), ran: true, filesScanned: scanned, ...extras(s) };
  const byRule = {};
  const rows = [];
  let undetermined = 0;
  const wt = _wtBucket();
  for (const f of j.findings) {
    if (!f || typeof f !== 'object') continue;
    const row = rowOf(f);
    if (_setAsideWorktree(wt, row)) continue;
    if (row.sev) { c[row.sev]++; c.total++; } else undetermined++;
    byRule[row.rule] = byRule[row.rule] || { count: 0, sev: row.sev };
    byRule[row.rule].count++;
    rows.push(row);
  }
  if (undetermined) c.undetermined = undetermined;
  if (wt.total) c.worktrees = _worktreesOf(wt, c.total + undetermined + wt.total, file);
  c.byRule = byRule;
  if (s.partial === true) {
    const reasons = Array.isArray(s.partialReasons) ? s.partialReasons.map((r) => String(r).slice(0, 240)) : [];
    c.partial = { reasons, note: `${tool} measured only part of what it found (${reasons.join('; ') || 'reason unstated'}), so these counts are a floor.` };
  }
  return { ...c, ..._detailFor(key, rows) };
}
const _wpSev = (s) => (['crit', 'high', 'med', 'low'].includes(s) ? s : '');
const _count = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function _wpIntegrityCounts(dir, file) {
  return _wordpressCounts(dir, file, 'wp-integrity', 'wpIntegrity',
    (f) => ({ rule: String(f.rule || ''), file: String(f.path || ''), sev: _wpSev(f.sev), cwe: String(f.cwe || ''), message: capMessage(String(f.detail || '')) }),
    (s) => {
      const k = s.components && typeof s.components === 'object' ? s.components : {};
      return { verified: _count(k.verified), unverifiable: _count(k.unverifiable), notMeasured: Array.isArray(s.notMeasured) ? s.notMeasured.length : 0 };
    });
}

export function _wpAdvisoriesCounts(dir, file) {
  return _wordpressCounts(dir, file, 'wp-advisories', 'wpAdvisories',
    (f) => ({ rule: String(f.rule || ''), file: String(f.path || ''), component: String(f.component || ''), version: String(f.version || ''),
      advisories: _count(f.advisories), kev: f.kev === true, exploited: f.exploited === true, fixedIn: String(f.fixedIn || ''),
      sev: _wpSev(f.sev), cwe: String(f.cwe || ''), message: capMessage(String(f.detail || '')) }),
    (s) => {
      const k = s.components && typeof s.components === 'object' ? s.components : {};
      return { checked: _count(k.checked), unknownToSource: _count(k.unknownToSource), notMeasured: Array.isArray(s.notMeasured) ? s.notMeasured.length : 0 };
    });
}
