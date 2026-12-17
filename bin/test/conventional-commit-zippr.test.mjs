// The zippr rule set: owner's categories, 90 characters, active voice, security subjects that name no hole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConventional, rulesFor } from '../lib/conventional-commit.mjs';

const zippr = rulesFor('zippr').opts;
const check = (msg) => validateConventional(msg, zippr);
const passes = (msg) => assert.equal(check(msg).ok, true, `${msg} -> ${JSON.stringify(check(msg).errors)}`);
const refuses = (msg, part) => {
  const v = check(msg);
  assert.equal(v.ok, false, `${msg} should be refused`);
  if (part) assert.ok(v.errors.some((e) => e.message.includes(part)), `${msg}: no error mentions '${part}': ${JSON.stringify(v.errors)}`);
};

test('passes the owner examples', () => {
  passes('fix(site): stop sign-in client throwing during server rendering');
  passes('test(e2e): read refusal text on Global › Activity checks (prev: URL only)');
  passes('ops(deploy): droplet/worker to Deno 2.9.9');
  passes('security(app): membership row perms update');
  passes('security(db): access rules update (6)');
  passes('change(app)!: remove card checkout from Billing');
});

test('passes the present tense as well as the command form', () => {
  passes('fix(site): stops sign-in client throwing during server rendering');
  passes('clarity(app): rewords expiry banner on Billing');
});

test('refuses a type outside the owner categories', () => {
  refuses('feat(site): add CSV export to Reporting', "type 'feat'");
});

test('refuses an area outside the zippr areas', () => {
  refuses('fix(frontend): stop sign-in client throwing', "scope 'frontend'");
});

test('refuses a subject over 90 characters', () => {
  refuses(`fix(site): stop ${'x'.repeat(80)}`, 'the cap is 90');
});

test('refuses an article or a passive auxiliary as the first word', () => {
  refuses('fix(site): the sign-in client builds again', "'the'");
  refuses('security(db): are refused for other sites', 'passive');
  refuses('fix(site): was broken during server rendering', 'passive');
});

test('refuses a past-tense opener', () => {
  refuses('fix(site): stopped sign-in client throwing', 'not the imperative');
});

test('refuses a security subject that names the hole', () => {
  refuses('security(db): close cross-tenant access paths (6)', 'names the hole');
  refuses('security(app): stop leak of member list', 'names the hole');
  refuses('security(edge): block IDOR on invoice reads', 'names the hole');
});

test('allows the hole words outside a security subject', () => {
  passes('fix(edge): stop leak of file handles in log flush');
});

test('allows the object-first form only for security', () => {
  refuses('fix(app): membership row perms update');
});

test('allows the version form only with a version', () => {
  refuses('ops(deploy): droplet/worker to latest');
});
