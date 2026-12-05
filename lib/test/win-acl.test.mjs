// lib/win-acl.mjs: a file is ours on Windows when this user owns it and no allow ACE gives another
// account the access asked about; a check that cannot run refuses. The verdict is pure and runs
// everywhere; the live reads run on Windows.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { READ, WRITE, aclWhy, readAcls, restrictToOwner, windowsAclRefusal } from '../win-acl.mjs';

const ME = 'S-1-5-21-1-2-3-1001';
const OTHER = 'S-1-5-21-1-2-3-1002';
const FULL = 0x1f01ff;
const ace = (sid, mask, extra = {}) => ({ sid, allow: true, mask, inheritOnly: false, ...extra });
const own = (aces) => ({ owner: ME, aces: [ace(ME, FULL), ace('S-1-5-18', FULL), ace('S-1-5-32-544', FULL), ...aces] });
const file = { kind: 'the key', access: READ | WRITE };
const dir = { kind: 'the dir', access: WRITE };

test('this user, SYSTEM and Administrators alone pass; deny, inherit-only and attribute-only ACEs do not count', () => {
  assert.equal(aclWhy(own([]), ME, file), null);
  assert.equal(aclWhy(own([ace('S-1-1-0', FULL, { allow: false }), ace('S-1-3-0', 0x10000000, { inheritOnly: true }), ace(OTHER, 0x80 | 0x100000)]), ME, file), null);
});

test('a file another account can read or write is refused, by name for the well-known groups', () => {
  assert.match(aclWhy(own([ace('S-1-1-0', 0x120089)]), ME, file), /^the key grants Everyone \(S-1-1-0\) read access$/);
  assert.match(aclWhy(own([ace('S-1-5-32-545', 0x80000000)]), ME, file), /grants Users \(S-1-5-32-545\) read access/);
  assert.match(aclWhy(own([ace('S-1-5-11', 0x2)]), ME, file), /grants Authenticated Users \(S-1-5-11\) write access/);
  assert.match(aclWhy(own([ace(OTHER, 0x40000)]), ME, file), new RegExp(`grants ${OTHER} write access`), 'WRITE_DAC');
  assert.match(aclWhy(own([ace(OTHER, -268435456)]), ME, file), /grants/, 'GENERIC_ALL as Get-Acl prints it, negative');
});

test('a directory others can list passes the write rule; one they can add to does not', () => {
  assert.equal(aclWhy(own([ace('S-1-5-32-545', 0x1200a9)]), ME, dir), null);
  assert.match(aclWhy(own([ace('S-1-5-32-545', 0x4)]), ME, dir), /the dir grants Users \(S-1-5-32-545\) write access/);
});

test('a file owned by another account is refused, even with a clean ACL', () => {
  assert.match(aclWhy({ ...own([]), owner: OTHER }, ME, file), new RegExp(`^the key is owned by ${OTHER}, not this user \\(${ME}\\)$`));
  assert.match(aclWhy({ ...own([]), owner: 'S-1-5-32-544' }, ME, file), /is owned by S-1-5-32-544/);
});

test('a check that cannot run, exits non-zero or answers junk refuses', () => {
  const path = tmpdir();
  const entries = [{ path, kind: 'the temp dir', access: WRITE }];
  for (const [run, why] of [
    [() => ({ error: Object.assign(new Error('gone'), { code: 'ENOENT' }) }), /Get-Acl did not run \(ENOENT\)/],
    [() => ({ status: 1, stdout: '', stderr: 'Access denied\nmore' }), /Get-Acl exited 1: Access denied$/],
    [() => ({ status: 0, stdout: 'not json', stderr: '' }), /answered something unreadable/],
    [() => ({ status: 0, stdout: JSON.stringify({ me: ME, files: [] }), stderr: '' }), /answered something unreadable/],
  ]) {
    assert.match(readAcls([path], { run }).why, why);
    assert.match(windowsAclRefusal(entries, { run }), /could not be read, so it is refused/);
  }
  assert.match(windowsAclRefusal([{ path: join(path, 'no-such-file-acl'), kind: 'the gone file', access: READ }]), /the gone file cannot be read \(ENOENT\)/);
});

const WIN_ONLY = { skip: process.platform !== 'win32' && 'Windows ACLs' };

test('live: a restricted file passes; shared with Everyone or Users it is refused; a restricted dir others may list passes the write rule', WIN_ONLY, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'win-acl-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const key = join(base, 'key');
  writeFileSync(key, 'secret');
  const icacls = (...args) => assert.equal(spawnSync('icacls', args).status, 0, args.join(' '));
  const check = (path, access) => windowsAclRefusal([{ path, kind: path, access }]);

  restrictToOwner(key);
  assert.equal(check(key, READ | WRITE), null, 'negative control: this user alone');
  icacls(key, '/grant', '*S-1-1-0:(R)');
  assert.match(check(key, READ | WRITE), /grants Everyone \(S-1-1-0\) read access/, 'the cached pass is not reused once the ACL changes');
  restrictToOwner(key);
  assert.equal(check(key, READ | WRITE), null, 'restrictToOwner drops an explicit grant');
  icacls(key, '/grant', '*S-1-5-32-545:(M)');
  assert.match(check(key, READ | WRITE), /grants Users \(S-1-5-32-545\)/);

  const sub = join(base, 'sub');
  mkdirSync(sub);
  restrictToOwner(sub, { dir: true });
  icacls(sub, '/grant', '*S-1-5-32-545:(RX)');
  assert.equal(check(sub, WRITE), null);
  icacls(sub, '/grant', '*S-1-5-11:(M)');
  assert.match(check(sub, WRITE), /grants Authenticated Users \(S-1-5-11\) write access/);
});

test('live: another owner is refused, where this account may hand ownership to Administrators', WIN_ONLY, (t) => {
  const base = mkdtempSync(join(tmpdir(), 'win-acl-owner-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const key = join(base, 'key');
  writeFileSync(key, 'secret');
  restrictToOwner(key);
  if (spawnSync('icacls', [key, '/setowner', '*S-1-5-32-544']).status !== 0) {
    t.skip('this account cannot give a file away (not elevated); the owner rule is pinned by the verdict test');
    return;
  }
  assert.match(windowsAclRefusal([{ path: key, kind: 'key', access: READ | WRITE }]), /key is owned by S-1-5-32-544, not this user/);
});
