import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTitle, titleFromEvent, parseArgs, EXIT } from '../title-check.mjs';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'title-check.mjs');

function scratch(t, rules) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-title-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (rules) execFileSync('git', ['config', 'commitwork.rules', rules], { cwd: dir });
  return dir;
}
const run = (cwd, args, env = {}) => spawnSync(process.execPath, [CLI, ...args], {
  cwd, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: '', ...env },
});

describe('checkTitle', () => {
  test('a commit-style title passes under a free-scope set', () => {
    assert.deepEqual(checkTitle('fix(sec038): stop reporting anon leaks for policies anon cannot reach', 'cobolwork-web'), { ok: true });
  });
  test('a declarative title is refused with the validator explanation', () => {
    const r = checkTitle('feat: the gate fails a patch', 'cobolwork-web');
    assert.equal(r.ok, false);
    assert.match(r.lines[0], /title does not meet the cobolwork-web commit subject rules/);
    assert.match(r.lines.join('\n'), /noun phrase/);
  });
  test('a title with no type prefix is refused', () => {
    assert.match(checkTitle('Login button broken on Safari', 'cobolwork-web').lines.join('\n'), /no `<type>: ` prefix/);
  });
  test('a title over the subject cap is refused', () => {
    assert.match(checkTitle(`fix: add ${'x'.repeat(80)}`, 'cobolwork-web').lines.join('\n'), /cap is 72/);
  });
  test('a line break is refused: a title has no body', () => {
    const r = checkTitle('fix: add x\n\nbody', 'cobolwork-web');
    assert.equal(r.ok, false);
    assert.match(r.lines[0], /one line/);
  });
  test('fixup!, Merge and Revert titles get no exemption', () => {
    for (const t of ['fixup! fix: add x', 'Merge branch main into dev', 'Revert "fix: add x"']) {
      assert.equal(checkTitle(t, 'cobolwork-web').ok, false, t);
    }
  });
  test('the commitwork set checks the scope name against its closed set, with no paths', () => {
    assert.equal(checkTitle('fix(commit-phase): refuse a forbidden trailer', 'commitwork').ok, true);
    const r = checkTitle('fix(sec038): stop reporting anon leaks', 'commitwork');
    assert.equal(r.ok, false);
    assert.match(r.lines.join('\n'), /scope 'sec038' is not in this repository's scope set/);
  });
  test('unset rules mean the commitwork set, as in the commit-msg hook', () => {
    assert.equal(checkTitle('fix(sec038): stop reporting anon leaks', null).ok, false);
  });
  test('--any-scope lifts the closed set and nothing else', () => {
    assert.equal(checkTitle('fix(sec038): stop reporting anon leaks', 'commitwork', { anyScope: true }).ok, true);
    const r = checkTitle('fix(sec038): the leaks stop', 'commitwork', { anyScope: true });
    assert.equal(r.ok, false);
    assert.match(r.lines[0], /commitwork commit subject rules \(any scope\)/);
    assert.equal(checkTitle('fix(): add x', 'commitwork', { anyScope: true }).ok, false);
  });
  test('an unknown rule set refuses every title', () => {
    const r = checkTitle('fix: add x', 'nope');
    assert.equal(r.ok, false);
    assert.match(r.lines[0], /rule sets are/);
  });
});

describe('titleFromEvent and parseArgs', () => {
  test('a pull-request title wins over the issue title a PR comment event also carries', () => {
    assert.equal(titleFromEvent({ pull_request: { title: 'a' }, issue: { title: 'b' } }), 'a');
    assert.equal(titleFromEvent({ issue: { title: 'b' } }), 'b');
    assert.equal(titleFromEvent({ push: {} }), null);
    assert.equal(titleFromEvent(null), null);
  });
  test('usage errors', () => {
    assert.ok(parseArgs([]).error);
    assert.ok(parseArgs(['a', 'b']).error);
    assert.ok(parseArgs(['--rules']).error);
    assert.ok(parseArgs(['--bogus', 'x']).error);
    assert.equal(parseArgs(['--', '--looks-like-a-flag']).title, '--looks-like-a-flag');
  });
});

describe('the CLI', () => {
  test('exit 0 on a passing title, 20 on a refusal with the explanation on stderr', (t) => {
    const dir = scratch(t, 'cobolwork-web');
    assert.equal(run(dir, ['fix: stop reporting anon leaks']).status, EXIT.OK);
    const r = run(dir, ['the leaks stop']);
    assert.equal(r.status, EXIT.REFUSED);
    assert.match(r.stderr, /title-check: REFUSED/);
  });
  test('the rule set comes from git config commitwork.rules, and --rules overrides it', (t) => {
    const open = scratch(t, 'cobolwork-web');
    const unset = scratch(t, null);
    assert.equal(run(open, ['fix(sec038): stop reporting anon leaks']).status, EXIT.OK);
    assert.equal(run(unset, ['fix(sec038): stop reporting anon leaks']).status, EXIT.REFUSED);
    assert.equal(run(unset, ['--rules', 'cobolwork-web', 'fix(sec038): stop reporting anon leaks']).status, EXIT.OK);
    assert.equal(run(unset, ['--any-scope', 'fix(sec038): stop reporting anon leaks']).status, EXIT.OK);
  });
  test('--github-event reads GITHUB_EVENT_PATH, and refuses a bad title from it', (t) => {
    const dir = scratch(t, 'cobolwork-web');
    const ok = join(dir, 'ok.json');
    const bad = join(dir, 'bad.json');
    writeFileSync(ok, JSON.stringify({ pull_request: { title: 'feat(api): add a title check' } }));
    writeFileSync(bad, JSON.stringify({ issue: { title: 'Title check would be nice' } }));
    assert.equal(run(dir, ['--github-event'], { GITHUB_EVENT_PATH: ok }).status, EXIT.OK);
    assert.equal(run(dir, ['--github-event', bad]).status, EXIT.REFUSED);
  });
  test('exit 21 when the event cannot give a title, 22 on usage', (t) => {
    const dir = scratch(t, 'cobolwork-web');
    const none = join(dir, 'push.json');
    writeFileSync(none, JSON.stringify({ ref: 'refs/heads/main' }));
    assert.equal(run(dir, ['--github-event']).status, EXIT.NO_TITLE);
    assert.equal(run(dir, ['--github-event', join(dir, 'absent.json')]).status, EXIT.NO_TITLE);
    assert.equal(run(dir, ['--github-event', none]).status, EXIT.NO_TITLE);
    assert.equal(run(dir, []).status, EXIT.USAGE);
  });
});
