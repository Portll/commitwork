// A handle held inside the lock directory (another process reading owner.json) makes Windows refuse
// the release's rename. That refusal is transient: release must wait it out, not leak the lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock } from '../lockfile.mjs';

const WIN = { skip: process.platform !== 'win32' && 'the refusal is a Windows sharing rule; POSIX renames past open handles' };

/** A child that opens `file`, says so, holds it for `ms`, then exits. */
function holdOpen(file, ms) {
  return new Promise((ready, bad) => {
    const src = `const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('open\\n'); setTimeout(() => { fs.closeSync(fd); }, ${ms});`;
    const kid = spawn(process.execPath, ['-e', src, file], { stdio: ['ignore', 'pipe', 'inherit'] });
    kid.on('error', bad);
    kid.stdout.once('data', () => ready(kid));
  });
}
const exited = (kid) => new Promise((r) => (kid.exitCode !== null ? r() : kid.once('exit', r)));

test('release waits out a handle held inside the lock and removes the lock', WIN, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-lock-busy-'));
  try {
    const lockPath = join(dir, 'x.lock');
    const lock = acquireLock(lockPath, { label: 'busy-test' });
    assert.ok(lock.ok);
    const kid = await holdOpen(join(lockPath, 'owner.json'), 300);
    lock.release();
    await exited(kid);
    assert.equal(existsSync(lockPath), false, 'the lock must not survive its release');
    assert.deepEqual(readdirSync(dir), [], 'no .breaking guard or staging dir is left behind');
    assert.equal(acquireLock(lockPath, { label: 'next' }).ok, true, 'the next writer gets the lock at once');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('negative control: while the handle is held, the lock directory cannot be renamed', WIN, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-lock-busy-'));
  try {
    const lockPath = join(dir, 'x.lock');
    const lock = acquireLock(lockPath, { label: 'busy-test' });
    const kid = await holdOpen(join(lockPath, 'owner.json'), 300);
    const { renameSync } = await import('node:fs');
    assert.throws(() => renameSync(lockPath, `${lockPath}.moved`), (e) => ['EPERM', 'EACCES', 'EBUSY'].includes(e.code));
    await exited(kid);
    lock.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
