// The pull request review (bin/lib/github-pr-review.mjs): which lines a comment may sit on, where each
// finding goes, what a comment may say, and the requests it makes, against a fake GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  commentableLines, readFindings, planReview, commentBody, reviewBody, summaryBody, seenMarkers, findSummary, fenced, markerOf,
  fileAnnotations, pullOf, readHandoff, isSecretFinding, review, post, SUMMARY_MARKER,
} from '../lib/github-pr-review.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'cw-pr-review-'));
const HEAD = 'a'.repeat(40);
// Built at run time: a literal of this shape is rejected by GitHub push protection.
const FAKE_KEY = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');

const result = (ruleId, level, uri, line, text, fp, lane = 'sast') => ({
  ruleId, level, message: { text },
  ...(uri ? { locations: [{ physicalLocation: { artifactLocation: { uri, uriBaseId: '%SRCROOT%' }, ...(line ? { region: { startLine: line } } : {}) } }] } : {}),
  partialFingerprints: { 'commitworkIdentity/v1': fp },
  properties: { severity: { error: 'high', warning: 'med', note: 'low' }[level], lane },
});
const SARIF = {
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'commitwork', rules: [
      { id: 'sastSemgrep/eval', shortDescription: { text: 'Semgrep: eval' }, helpUri: 'https://example.test/eval' },
      { id: 'secrets/aws-key', shortDescription: { text: 'gitleaks: aws-key' }, helpUri: 'javascript:alert(1)' },
    ] } },
    invocations: [{ toolExecutionNotifications: [
      { descriptor: { id: 'sast' }, level: 'warning', message: { text: 'sast: did not measure — tool:semgrep (not on PATH)' } },
      { descriptor: { id: 'deps-osv' }, level: 'note', message: { text: 'deps-osv: reduced coverage' } },
    ] }],
    results: [
      result('sastSemgrep/eval', 'error', 'src/a.js', 3, 'eval of user input @someone', '1111111111111111:0'),
      result('sastSemgrep/eval', 'warning', 'src/a.js', 40, 'eval outside the hunk', '2222222222222222:0'),
      result('secrets/aws-key', 'error', 'src/a.js', 4, FAKE_KEY, '3333333333333333:0', 'secrets-gitleaks'),
      result('iac/x', 'note', 'Dockerfile', 1, 'a note', '4444444444444444:0', 'iac-config'),
      result('deps/GHSA-1', 'error', 'untouched/package-lock.json', 0, 'left-pad@1.0.0: bad', '5555555555555555:0', 'deps-osv'),
      result('deps/GHSA-2', 'warning', '', 0, 'no file', '6666666666666666:0', 'deps-osv'),
      { ruleId: 'odd', level: 'none', message: { text: 'not a result level' } },
    ],
  }],
};
const PATCH_A = '@@ -1,3 +1,5 @@\n line1\n-old\n+new2\n+new3\n+new4\n line5\n\\ No newline at end of file';

test('commentableLines keeps added and context lines on the new side, across hunks', () => {
  assert.deepEqual([...commentableLines(PATCH_A)], [1, 2, 3, 4, 5]);
  assert.deepEqual([...commentableLines('@@ -10 +20,2 @@\n-x\n+y\n z\n@@ -50,1 +60 @@\n+only')], [20, 21, 60]);
  assert.equal(commentableLines('').size, 0);
  assert.equal(commentableLines(undefined).size, 0);
});

test('readFindings reads the result levels only, with location, fingerprint and rule text, and fails closed', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'x.sarif'), JSON.stringify(SARIF));
  const r = readFindings(join(dir, 'x.sarif'));
  assert.equal(r.state, 'ok');
  assert.equal(r.findings.length, 6);
  assert.deepEqual(r.findings[0], { ruleId: 'sastSemgrep/eval', level: 'error', severity: 'high', lane: 'sast', path: 'src/a.js', line: 3,
    message: 'eval of user input @someone', fingerprint: '1111111111111111:0', ruleText: 'Semgrep: eval', helpUri: 'https://example.test/eval' });
  assert.deepEqual(r.unmeasured, ['sast: did not measure — tool:semgrep (not on PATH)']);
  assert.equal(readFindings(join(dir, 'absent.sarif')).state, 'absent');
  writeFileSync(join(dir, 'torn.sarif'), '{"runs": [');
  assert.equal(readFindings(join(dir, 'torn.sarif')).state, 'unparseable');
  writeFileSync(join(dir, 'empty.sarif'), '{"runs": []}');
  assert.equal(readFindings(join(dir, 'empty.sarif')).state, 'never-ran');
  // commitwork marks a run with an unmeasured lane unsuccessful: zero results there is a measured zero with lanes missing.
  writeFileSync(join(dir, 'zero.sarif'), JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'commitwork' } }, results: [], invocations: [{ executionSuccessful: false,
    toolExecutionNotifications: [{ level: 'warning', message: { text: 'sast: did not measure' } }] }] }] }));
  const zero = readFindings(join(dir, 'zero.sarif'));
  assert.deepEqual([zero.state, zero.findings.length, zero.unmeasured.length], ['ok', 0, 1]);
  assert.match(zero.unmeasured[0], /did not measure/);
  // A fingerprint that is not the export's shape is hashed, so a marker built from it cannot close an HTML comment.
  const odd = structuredClone(SARIF);
  odd.runs[0].results[0].partialFingerprints['commitworkIdentity/v1'] = 'x --> <img src=x>';
  writeFileSync(join(dir, 'odd.sarif'), JSON.stringify(odd));
  assert.match(readFindings(join(dir, 'odd.sarif')).findings[0].fingerprint, /^[0-9a-f]{32}$/);
  assert.equal(readFindings(join(dir, 'x.sarif'), { untrusted: true }).findings[0].helpUri, '', 'an untrusted log keeps no link');
});

const findingsOf = () => {
  const dir = tmp();
  writeFileSync(join(dir, 'x.sarif'), JSON.stringify(SARIF));
  return readFindings(join(dir, 'x.sarif')).findings;
};
const FILES = new Map([['src/a.js', commentableLines(PATCH_A)], ['Dockerfile', null]]);

test('a finding dismissed on the base commit is not shown again; an exclusion this change adds still is', () => {
  const dir = tmp();
  const doc = structuredClone(SARIF);
  doc.runs[0].results[0].suppressions = [{ kind: 'external', status: 'accepted', justification: 'dismissed' }];
  doc.runs[0].results[1].suppressions = [{ kind: 'inSource', status: 'underReview', justification: 'added here' }];
  writeFileSync(join(dir, 'x.sarif'), JSON.stringify(doc));
  const r = readFindings(join(dir, 'x.sarif'));
  assert.equal(r.dismissed, 1);
  assert.deepEqual(r.findings.map((f) => f.fingerprint).slice(0, 2), ['2222222222222222:0', '3333333333333333:0']);
  const plan = { ...planReview({ findings: r.findings, files: FILES }), dismissed: r.dismissed };
  assert.match(summaryBody(plan, {}), /1 dismissed or excluded on the base commit/);
});

test('planReview: changed lines inline, the rest of a changed file in the body, unchanged files counted', () => {
  const plan = planReview({ findings: findingsOf(), files: FILES, minLevel: 'note', maxComments: 20 });
  assert.deepEqual(plan.comments.map((c) => [c.path, c.line, c.side]), [['src/a.js', 3, 'RIGHT'], ['src/a.js', 4, 'RIGHT']]);
  assert.deepEqual(plan.inChangedFiles.map((f) => f.fingerprint), ['2222222222222222:0', '4444444444444444:0'], 'line 40 is outside the hunk; Dockerfile has no patch');
  assert.deepEqual([plan.untouched, plan.unplaced, plan.elsewhere.length], [1, 1, 0]);
  const all = planReview({ findings: findingsOf(), files: FILES, minLevel: 'note', scope: 'all' });
  assert.deepEqual(all.elsewhere.map((f) => f.repoPath), ['untouched/package-lock.json', ''], 'scope all lists unchanged files and unplaced findings too');
});

test('planReview honours the level, the cap, earlier markers, the path prefix and a head mismatch', () => {
  const f = findingsOf();
  assert.equal(planReview({ findings: f, files: FILES, minLevel: 'error' }).belowLevel, 3);
  assert.equal(planReview({ findings: f, files: FILES }).belowLevel, 1, 'the default level is warning');
  const capped = planReview({ findings: f, files: FILES, minLevel: 'note', maxComments: 1 });
  assert.deepEqual(capped.comments.map((c) => c.line), [3], 'the first of equal levels by path and line');
  assert.equal(capped.onChangedLines.length, 2, 'past the cap stays in the summary, not away');
  const seen = planReview({ findings: f, files: FILES, minLevel: 'note', seen: new Set(['1111111111111111:0']) });
  assert.equal(seen.already, 1);
  assert.deepEqual(seen.comments.map((c) => c.line), [4]);
  const nested = planReview({ findings: f, files: new Map([['pkg/src/a.js', commentableLines(PATCH_A)]]), minLevel: 'note', prefix: 'pkg' });
  assert.deepEqual(nested.comments.map((c) => c.path), ['pkg/src/a.js', 'pkg/src/a.js']);
  const mismatch = planReview({ findings: f, files: FILES, minLevel: 'note', inline: false });
  assert.deepEqual([mismatch.comments.length, mismatch.onChangedLines.length], [0, 2]);
  assert.deepEqual(planReview({ findings: [...f].reverse(), files: FILES, minLevel: 'note' }), planReview({ findings: f, files: FILES, minLevel: 'note' }), 'input order does not change the review');
});

test('a comment fences scanner text, withholds a secret, links only https help, and carries its marker', () => {
  const [evalF, , secretF] = findingsOf();
  const body = commentBody(evalF);
  assert.match(body, /^\*\*commitwork · high\*\* · `sastSemgrep\/eval` · lane `sast`/);
  assert.match(body, /```text\neval of user input @someone\n```/, 'a mention inside a fence notifies no one');
  assert.match(body, /\[About this rule\]\(https:\/\/example\.test\/eval\)/);
  assert.ok(body.endsWith(markerOf('1111111111111111:0')));
  assert.ok(isSecretFinding(secretF));
  const s = commentBody(secretF);
  assert.ok(!s.includes(FAKE_KEY), 'the secret is not repeated');
  assert.ok(!s.includes('javascript:'), 'a non-https help link is dropped');
  assert.equal(fenced('a ```` b'), '`````text\na ```` b\n`````', 'the fence is longer than any run inside it');
  assert.ok(fenced('x'.repeat(5000)).length < 1100);
});

test('markers and the summary comment count only from trusted authors', () => {
  const trusted = new Set(['github-actions[bot]']);
  const items = [
    { user: { login: 'github-actions[bot]' }, body: `x ${markerOf('1111111111111111:0')}` },
    { user: { login: 'contributor' }, body: markerOf('2222222222222222:0') },
    { user: null, body: markerOf('3333333333333333:0') },
  ];
  assert.deepEqual([...seenMarkers(items, trusted)], ['1111111111111111:0']);
  const comments = [
    { id: 5, user: { login: 'contributor' }, body: `${SUMMARY_MARKER}\nfake` },
    { id: 9, user: { login: 'github-actions[bot]' }, body: `${SUMMARY_MARKER}\nnewer` },
    { id: 8, user: { login: 'github-actions[bot]' }, body: `${SUMMARY_MARKER}\nolder` },
    { id: 7, user: { login: 'github-actions[bot]' }, body: `quoting ${SUMMARY_MARKER}` },
  ];
  assert.equal(findSummary(comments, trusted).id, 8, 'the oldest trusted comment that starts with the marker');
  assert.equal(findSummary(comments.slice(0, 1), trusted), null);
});

test('the summary lists the current state, counts what it leaves out, and names unmeasured lanes', () => {
  const plan = planReview({ findings: findingsOf(), files: FILES, minLevel: 'note' });
  const body = summaryBody(plan, { unmeasured: ['sast: did not measure'], runUrl: 'https://github.com/o/r/actions/runs/1', headSha: HEAD, minLevel: 'note' });
  assert.ok(body.startsWith(`${SUMMARY_MARKER}\n### commitwork\n\n4 finding(s) at level note or above in files this pull request changes at \`aaaaaaaaaaaa\`, 2 of them on changed lines.`));
  assert.match(body, /On changed lines:\n\n- \*\*high\*\* `sastSemgrep\/eval` at `src\/a\.js:3`/);
  assert.match(body, /- \*\*high\*\* `secrets\/aws-key` at `src\/a\.js:4`: `a secret-scanning rule matched`/);
  assert.ok(!body.includes(FAKE_KEY), 'the summary withholds a secret too');
  assert.match(body, /Elsewhere in changed files:\n\n- \*\*medium\*\* `sastSemgrep\/eval` at `src\/a\.js:40`/);
  assert.match(body, /Not listed: 1 in files this pull request does not change \(`review-scope: all` lists them\), 1 with no file\./);
  assert.match(body, /1 lane\(s\) did not measure, so they are neither clean nor a finding/);
  assert.match(body, /\[The run that last changed this comment\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\) has the SARIF/);
  assert.match(summaryBody(planReview({ findings: findingsOf(), files: FILES, inline: false }), { headMismatch: true }), /not this pull request's head commit/);
  assert.match(summaryBody(plan, { inlineRefused: 'Line could not be resolved' }), /GitHub refused the inline comments/);
  assert.match(summaryBody(planReview({ findings: [], files: FILES }), {}), /No finding at level warning or above/);
  assert.match(reviewBody(2), /2 new finding\(s\) on changed lines/);
});

test('annotations escape properties and data, and stop at ten of a kind', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ ruleId: 'r', level: 'warning', repoPath: 'a,b:c.js', line: i + 1, message: 'm\n::error::x', lane: 'sast', fingerprint: String(i) }));
  const out = fileAnnotations(many);
  assert.equal(out.length, 10);
  assert.equal(out[0], '::warning file=a%2Cb%3Ac.js,line=1,title=commitwork r::m ::error::x', 'a newline in scanner text cannot start a second command');
});

test('pullOf reads the event and calls a missing or different head repository a fork', () => {
  const ev = (head) => ({ pull_request: { number: 7, head: { sha: HEAD, repo: head && { full_name: head } }, base: { repo: { full_name: 'o/r' } } } });
  assert.deepEqual(pullOf(ev('o/r')), { number: 7, headSha: HEAD, base: 'o/r', headRepo: 'o/r', fork: false });
  assert.equal(pullOf(ev('someone/r')).fork, true);
  assert.equal(pullOf(ev(null)).fork, true);
  assert.equal(pullOf({}), null);
});

test('readHandoff accepts only its own shape', () => {
  const dir = tmp();
  const at = (o) => { const p = join(dir, `${Math.random()}.json`); writeFileSync(p, typeof o === 'string' ? o : JSON.stringify(o)); return p; };
  const good = { version: 1, pull: 7, headSha: HEAD, checkoutSha: HEAD, prefix: 'pkg' };
  assert.deepEqual(readHandoff(at(good)), { ok: true, pull: 7, headSha: HEAD, checkoutSha: HEAD, prefix: 'pkg' });
  for (const bad of [{ ...good, version: 2 }, { ...good, pull: '7' }, { ...good, headSha: 'main' }, { ...good, checkoutSha: 'x' }, { ...good, prefix: '../x' }, { ...good, prefix: '/etc' }, { ...good, prefix: 'a\nb' }, '{']) {
    assert.equal(readHandoff(at(bad)).ok, false, JSON.stringify(bad));
  }
  assert.equal(readHandoff(join(dir, 'absent.json')).ok, false);
});

// ── review() and post(), against a fake GitHub ───────────────────────────────

function fakeGitHub(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.search, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.authorization });
    const r = routes[`${init.method} ${u.pathname}`];
    const [status, json] = typeof r === 'function' ? r(calls.at(-1)) : (r || [404, { message: 'Not Found' }]);
    return { ok: status >= 200 && status < 300, status, statusText: '', text: async () => JSON.stringify(json) };
  };
  return { calls, fetchImpl };
}
const writes = (gh) => gh.calls.filter((c) => c.method !== 'GET');
const BASE_ROUTES = {
  'GET /repos/o/r/pulls/7/files': [200, [{ filename: 'src/a.js', patch: PATCH_A }, { filename: 'Dockerfile' }]],
  'GET /repos/o/r/pulls/7/comments': [200, []],
  'GET /repos/o/r/issues/7/comments': [200, []],
  'POST /repos/o/r/pulls/7/reviews': [200, { html_url: 'https://github.test/o/r/pull/7#pullrequestreview-1' }],
  'POST /repos/o/r/issues/7/comments': [201, { id: 40, html_url: 'https://github.test/o/r/pull/7#issuecomment-40' }],
  'PATCH /repos/o/r/issues/comments/40': [200, { id: 40, html_url: 'https://github.test/o/r/pull/7#issuecomment-40' }],
};

function setup({ event = 'pull_request', head = 'o/r', checkoutSha = HEAD, routes = {}, extraEnv = {}, handoff = false } = {}) {
  const dir = tmp();
  const sarifPath = join(dir, 'x.sarif');
  writeFileSync(sarifPath, JSON.stringify(SARIF));
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, head: { sha: HEAD, repo: { full_name: head } }, base: { repo: { full_name: 'o/r' } } } }));
  const env = { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't0ken', GITHUB_API_URL: 'https://api.test',
    GITHUB_SERVER_URL: 'https://github.test', GITHUB_RUN_ID: '99', GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'summary'), ...extraEnv };
  writeFileSync(env.GITHUB_OUTPUT, '');
  const gh = fakeGitHub({ ...BASE_ROUTES, ...routes });
  const logs = [];
  const handoffPath = join(dir, 'commitwork-review.json');
  const go = () => review({ sarifPath, prefix: '', checkoutSha, minLevel: 'warning', maxComments: 25, scope: 'diff', handoff, handoffPath, env, fetchImpl: gh.fetchImpl, log: (l) => logs.push(l) });
  return { go, gh, logs, env, dir, sarifPath, handoffPath };
}
const outputsOf = (env) => Object.fromEntries(readFileSync(env.GITHUB_OUTPUT, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const bot = (body, extra = {}) => ({ user: { login: 'github-actions[bot]' }, body, ...extra });

test('a first run posts one COMMENT review with inline comments and creates the summary comment', async () => {
  const { go, gh, env } = setup();
  const r = await go();
  assert.deepEqual([r.outcome, r.failed, r.comments], ['posted', false, 2]);
  const [rev, summary] = writes(gh);
  assert.equal(rev.auth, 'Bearer t0ken');
  assert.equal(rev.path, '/repos/o/r/pulls/7/reviews');
  assert.equal(rev.body.event, 'COMMENT', 'a review never approves or requests changes');
  assert.equal(rev.body.commit_id, HEAD);
  assert.deepEqual(rev.body.comments.map((c) => c.line), [3, 4]);
  assert.deepEqual([summary.method, summary.path], ['POST', '/repos/o/r/issues/7/comments']);
  assert.ok(summary.body.body.startsWith(SUMMARY_MARKER));
  assert.match(summary.body.body, /\(https:\/\/github\.test\/o\/r\/actions\/runs\/99\) has the SARIF/);
  assert.equal(writes(gh).length, 2);
  assert.ok(gh.calls.filter((c) => c.method === 'GET').every((c) => c.query.includes('per_page=100')));
  assert.deepEqual(outputsOf(env), { review: 'posted', 'review-comments': '2', 'review-url': 'https://github.test/o/r/pull/7#pullrequestreview-1',
    'summary-url': 'https://github.test/o/r/pull/7#issuecomment-40', 'review-handoff': '', failed: 'false' });
});

test('a re-run edits the summary in place and posts no review for findings already reported', async () => {
  const first = setup();
  await first.go();
  const summaryText = writes(first.gh)[1].body.body;
  const routes = {
    'GET /repos/o/r/pulls/7/comments': [200, [bot(markerOf('1111111111111111:0')), bot(markerOf('3333333333333333:0'))]],
    'GET /repos/o/r/issues/7/comments': [200, [bot(summaryText, { id: 40, html_url: 'https://github.test/o/r/pull/7#issuecomment-40' })]],
  };
  const same = setup({ routes, extraEnv: { GITHUB_RUN_ID: '100' } });
  const r = await same.go();
  assert.equal(r.outcome, 'nothing-new');
  assert.equal(writes(same.gh).length, 0, 'a summary that differs only in the run it links is not edited');
  assert.equal(r.summaryUrl, 'https://github.test/o/r/pull/7#issuecomment-40');
  const changed = setup({ routes: { ...routes, 'GET /repos/o/r/issues/7/comments': [200, [bot(`${SUMMARY_MARKER}\nold`, { id: 40 })]] } });
  const r2 = await changed.go();
  assert.equal(r2.outcome, 'updated');
  assert.deepEqual(writes(changed.gh).map((c) => `${c.method} ${c.path}`), ['PATCH /repos/o/r/issues/comments/40']);
});

test('a clean run creates no summary but corrects one that exists', async () => {
  const clean = { version: '2.1.0', runs: [{ tool: { driver: { name: 'commitwork' } }, results: [], invocations: [{ executionSuccessful: true }] }] };
  const s = setup();
  writeFileSync(s.sarifPath, JSON.stringify(clean));
  assert.equal((await s.go()).outcome, 'nothing-new');
  assert.equal(writes(s.gh).length, 0);
  const t = setup({ routes: { 'GET /repos/o/r/issues/7/comments': [200, [bot(`${SUMMARY_MARKER}\nold`, { id: 40 })]] } });
  writeFileSync(t.sarifPath, JSON.stringify(clean));
  assert.equal((await t.go()).outcome, 'updated');
  assert.match(writes(t.gh)[0].body.body, /No finding at level warning or above/);
});

test('a fork pull request hands off, annotates the changed lines, and is not a failure', async () => {
  const { go, gh, logs, env, handoffPath } = setup({ head: 'someone/r' });
  const r = await go();
  assert.deepEqual([r.outcome, r.failed], ['fork-handoff', false]);
  assert.equal(writes(gh).length, 0, 'a fork run writes nothing to GitHub');
  assert.deepEqual(JSON.parse(readFileSync(handoffPath, 'utf8')), { version: 1, pull: 7, headSha: HEAD, checkoutSha: HEAD, prefix: '' });
  assert.equal(outputsOf(env)['review-handoff'], handoffPath);
  assert.ok(logs.some((l) => l.startsWith('::error file=src/a.js,line=3,')));
  assert.ok(!logs.some((l) => l.includes(FAKE_KEY)), 'a secret is not repeated in an annotation either');
  assert.ok(logs.some((l) => l.startsWith('::warning::commitwork review: fork-handoff')));
});

test('handoff mode writes the hand-off file and makes no request at all', async () => {
  const { go, gh, handoffPath } = setup({ handoff: true, extraEnv: { GITHUB_TOKEN: '' } });
  const r = await go();
  assert.deepEqual([r.outcome, r.failed], ['handed-off', false]);
  assert.equal(gh.calls.length, 0);
  assert.equal(readHandoff(handoffPath).ok, true);
});

test('a checkout that is not the head commit puts nothing inline', async () => {
  const { go, gh } = setup({ checkoutSha: 'b'.repeat(40) });
  const r = await go();
  assert.deepEqual([r.outcome, r.comments], ['updated', 0]);
  assert.deepEqual(writes(gh).map((c) => c.path), ['/repos/o/r/issues/7/comments']);
  assert.match(writes(gh)[0].body.body, /not this pull request's head commit/);
});

test('a refused line moves the findings to the summary; a refused token and a broken API fail closed', async () => {
  const flaky = setup({ routes: { 'POST /repos/o/r/pulls/7/reviews': [422, { message: 'Line could not be resolved' }] } });
  const r1 = await flaky.go();
  assert.deepEqual([r1.outcome, r1.failed], ['posted-without-inline', false]);
  assert.match(writes(flaky.gh).at(-1).body.body, /GitHub refused the inline comments/);
  const forbidden = setup({ routes: { 'POST /repos/o/r/pulls/7/reviews': [403, { message: 'Resource not accessible by integration' }] } });
  const r2 = await forbidden.go();
  assert.deepEqual([r2.outcome, r2.failed], ['forbidden', true]);
  assert.match(r2.detail, /pull-requests: write/);
  const broken = setup({ routes: { 'GET /repos/o/r/pulls/7/files': [500, { message: 'boom' }] } });
  const r3 = await broken.go();
  assert.deepEqual([r3.outcome, r3.failed], ['api-error', true]);
  assert.ok(broken.logs.some((l) => l.startsWith('::error::commitwork review: api-error')));
});

test('no token, no SARIF and a non-pull-request event are each named; only the event is not a failure', async () => {
  const push = await setup({ event: 'push' }).go();
  assert.deepEqual([push.outcome, push.failed], ['not-a-pull-request', false]);
  const target = await setup({ event: 'pull_request_target' }).go();
  assert.equal(target.outcome, 'not-a-pull-request', 'pull_request_target is not served');
  const noToken = await setup({ extraEnv: { GITHUB_TOKEN: '' } }).go();
  assert.deepEqual([noToken.outcome, noToken.failed], ['no-token', true]);
  const s = setup();
  const r = await review({ sarifPath: join(tmp(), 'absent.sarif'), prefix: '', checkoutSha: HEAD, minLevel: 'warning', maxComments: 25, scope: 'diff', env: s.env, fetchImpl: s.gh.fetchImpl, log: () => {} });
  assert.deepEqual([r.outcome, r.failed], ['no-sarif', true]);
});

test('a dry run writes the requests it would send and sends none', async () => {
  const dir = tmp();
  const { go, gh } = setup({ extraEnv: { CW_REVIEW_DRY_RUN: join(dir, 'review.json') } });
  const r = await go();
  assert.equal(r.outcome, 'posted');
  assert.equal(writes(gh).length, 0);
  const written = JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8'));
  assert.deepEqual(written.map((w) => `${w.method} ${w.path}`), ['POST /repos/o/r/pulls/7/reviews', 'POST /repos/o/r/issues/7/comments']);
  assert.equal(written[0].body.comments.length, 2);
});

function postSetup({ run = {}, pr = {}, handoff = {}, routes = {}, extraEnv = {} } = {}) {
  const s = setup({ head: 'someone/r', handoff: true });
  writeFileSync(s.handoffPath, JSON.stringify({ version: 1, pull: 7, headSha: HEAD, checkoutSha: HEAD, prefix: '', ...handoff }));
  const eventPath = join(s.dir, 'run.json');
  writeFileSync(eventPath, JSON.stringify({ workflow_run: { event: 'pull_request', head_sha: HEAD, head_repository: { full_name: 'someone/r' }, ...run } }));
  Object.assign(s.env, { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: eventPath, ...extraEnv });
  const gh = fakeGitHub({ ...BASE_ROUTES, 'GET /repos/o/r/pulls/7': [200, { state: 'open', head: { sha: HEAD, repo: { full_name: 'someone/r' } }, ...pr }], ...routes });
  const go = () => post({ sarifPath: s.sarifPath, handoffPath: s.handoffPath, minLevel: 'warning', maxComments: 25, scope: 'diff', env: s.env, fetchImpl: gh.fetchImpl, log: () => {} });
  return { go, gh };
}

test('post: a workflow_run job posts a fork\'s findings once the pull request\'s head matches the scanned commit', async () => {
  const { go, gh } = postSetup();
  const r = await go();
  assert.deepEqual([r.outcome, r.failed, r.comments], ['posted', false, 2]);
  assert.equal(gh.calls[0].path, '/repos/o/r/pulls/7', 'the pull request is checked before anything else');
  assert.ok(!writes(gh)[0].body.comments.some((c) => c.body.includes('example.test')), 'no link from an untrusted log');
});

test('post refuses a hand-off that does not match the run or the pull request, and posts nothing', async () => {
  const other = 'c'.repeat(40);
  const cases = [
    [{ handoff: { headSha: other } }, 'api-error'],
    [{ pr: { head: { sha: other, repo: { full_name: 'someone/r' } } } }, 'api-error'],
    [{ pr: { head: { sha: HEAD, repo: { full_name: 'mallory/r' } } } }, 'api-error'],
    [{ handoff: { prefix: '../../x' } }, 'api-error'],
    [{ extraEnv: { GITHUB_TOKEN: '' } }, 'no-token'],
  ];
  for (const [opts, outcome] of cases) {
    const { go, gh } = postSetup(opts);
    const r = await go();
    assert.deepEqual([r.outcome, r.failed], [outcome, true], JSON.stringify(opts));
    assert.equal(writes(gh).length, 0, JSON.stringify(opts));
  }
  const closed = postSetup({ pr: { state: 'closed' } });
  assert.deepEqual(Object.values((({ outcome, failed }) => ({ outcome, failed }))(await closed.go())), ['nothing-new', false]);
  const push = postSetup({ run: { event: 'push' } });
  assert.deepEqual(Object.values((({ outcome, failed }) => ({ outcome, failed }))(await push.go())), ['not-a-pull-request', false]);
  const notInline = postSetup({ handoff: { checkoutSha: '' } });
  const r = await notInline.go();
  assert.deepEqual([r.outcome, r.comments], ['updated', 0], 'a scan of the merge commit is summarised, not placed inline');
});
