// A path whose read Windows refuses. POSIX tests reach a non-ENOENT error with a path through a regular
// file (ENOTDIR); Windows answers that with ENOENT, so its non-ENOENT error is a denied read instead.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { denyRead } from '../../fs-unreadable.mjs';

export { REFUSED_ERRNO } from '../../fs-unreadable.mjs';

/**
 * Creates dir/locked/<name> (a file holding `content`, or a directory when content is null), denies
 * reading dir/locked (inherited, so the entry's stat, open and read give EPERM), runs fn(path), restores.
 * -> { ran: true, value } | { ran: false, why }; a promise of the same when fn is async.
 */
export function withRefusedPath(dir, name, fn, { content = 'x\n' } = {}) {
  const locked = join(dir, 'locked');
  mkdirSync(locked, { recursive: true });
  const p = join(locked, name);
  if (content === null) mkdirSync(p, { recursive: true });
  else writeFileSync(p, content);
  const lock = denyRead(locked);
  if (!lock.ok) return { ran: false, why: lock.why };
  let value;
  try { value = fn(p); } catch (e) { lock.restore(); throw e; }
  if (value && typeof value.then === 'function') {
    return value.then((v) => { lock.restore(); return { ran: true, value: v }; }, (e) => { lock.restore(); throw e; });
  }
  lock.restore();
  return { ran: true, value };
}
