// Windows ACL fixtures: a directory whose new entries Users may read, and the owner-only check a
// store written there must still pass, with a plain sibling as the negative control.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { READ, WRITE, currentSid, windowsAclRefusal } from '../../win-acl.mjs';

const USERS = 'S-1-5-32-545';

/** Grants Users an inheritable read on dir, so anything created inside without its own DACL is readable by them. */
export function openToUsers(dir) {
  const r = spawnSync('icacls', [dir, '/grant', `*${USERS}:(OI)(CI)(R)`], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `icacls could not open ${dir} to Users: ${r.stdout}`);
}

/** Takes WRITE_DAC on dir's new entries from this user, the owner's implicit right included (OWNER RIGHTS), so restrictToOwner fails there. */
export function denyAclChange(dir) {
  for (const ace of [['/grant', '*S-1-3-4:(OI)(CI)(RX)'], ['/deny', `*${currentSid()}:(OI)(CI)(WDAC)`]]) {
    const r = spawnSync('icacls', [dir, ...ace], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, `icacls ${ace.join(' ')}: ${r.stdout}`);
  }
}

export const aclRefusal = (path) => windowsAclRefusal([{ path, kind: path, access: READ | WRITE }]);

/** file is owner-only, while a plain file created in controlDir (default: beside it) is refused for the Users grant. */
export function assertOwnerOnly(file, controlDir = dirname(file)) {
  const control = join(controlDir, `${basename(file)}.control`);
  writeFileSync(control, '');
  try {
    assert.match(aclRefusal(control) ?? 'not refused', /Users/, 'negative control: a plain sibling inherits the Users grant');
  } finally { rmSync(control, { force: true }); }
  assert.equal(aclRefusal(file), null, `${file} must be readable by its owner alone`);
}
