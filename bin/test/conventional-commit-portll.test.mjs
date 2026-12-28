// The owner's categories outside zippr: spine and portll take any one-word area, commitwork-self keeps commitwork's scopes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConventional, rulesFor } from '../lib/conventional-commit.mjs';
import { checkTitle } from '../title-check.mjs';

const check = (set, msg) => validateConventional(msg, rulesFor(set).opts);
const ok = (set, msg) => assert.equal(check(set, msg).ok, true, `${set} should pass: ${msg}\n${JSON.stringify(check(set, msg).errors)}`);
const no = (set, msg) => assert.equal(check(set, msg).ok, false, `${set} should refuse: ${msg}`);

test('spine and portll take the categories with a one-word area', () => {
  for (const set of ['spine', 'portll']) {
    ok(set, 'fix(providers): refuse NVIDIA rerank models as chat');
    ok(set, 'ops(fleet): move spine store from the old host to the new one');
    ok(set, 'security(store): membership row perms update');
    ok(set, 'Merge port/lane-lab-20261217: NVIDIA rerank models are not offered as chat (#391)');
    no(set, 'feat(providers): refuse NVIDIA rerank models as chat');
    no(set, 'fix: refuse NVIDIA rerank models as chat');
    no(set, 'fix(Providers): refuse NVIDIA rerank models as chat');
    no(set, 'fix(store/gui): refuse NVIDIA rerank models as chat');
    no(set, 'fix(store): the store refuses rerank models');
    no(set, 'security(store): stop anon leak of membership rows');
    no(set, `fix(store): ${'refuse a very long subject '.repeat(4)}`);
  }
});

test('commitwork-self takes the categories over commitwork scopes', () => {
  ok('commitwork-self', 'fix(lib): retry a docker probe that timed out');
  ok('commitwork-self', 'new(commit-phase): check issue and pull-request titles as subjects');
  no('commitwork-self', 'feat(commit-phase): check issue and pull-request titles as subjects');
  no('commitwork-self', 'fix(store): retry a docker probe that timed out');
  no('commitwork-self', 'fix: retry a docker probe that timed out');
});

test('unset rules stay conventional for everyone else', () => {
  ok('', 'feat(commit-phase): check issue and pull-request titles as subjects');
  no('', 'new(commit-phase): check issue and pull-request titles as subjects');
});

test('a refused title quotes the rule set\'s own cap and verb form', () => {
  const lines = checkTitle(`fix(store): add ${'x'.repeat(95)}`, 'spine').lines.join('\n');
  assert.match(lines, /≤90 chars/);
  assert.match(lines, /<verb>/);
});
