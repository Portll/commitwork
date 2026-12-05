// commitwork — the one cross-process mutex primitive, plus crash-safe writes.
// Locks are directories carrying an owner token; acquisition and removal both go through rename(2)
// so every break/release is an atomic compare-and-delete, never an rmdir of the live lock path.
// A stale lock is taken over loudly; acquisition stamps mtime so a takeover reads fresh.
// Residual: the `.breaking` guard clears unconditionally past a short grace — worst case is two
// concurrent breakers, which requires a crash inside a microsecond-long critical section.
//
// The token is { pid, nonce, at, label, host, startedAt }. `host` and `startedAt` exist so a
// holder can be told apart from a corpse and from a stranger wearing its pid: a stamp alone keeps
// a crashed holder's permit for staleMs and hands a live holder's permit to the next contender
// at staleMs, and sweeps run for hours. The verdict (holderVerdict) is three-valued and 'unknown'
// is never dead — a pid is only meaningful on the host that wrote it, so a token from another host,
// or one with no host (pre-field format), keeps the stamp-age rule. A holder whose stamp would go
// stale calls refresh() on its handle; a live holder that does not refresh is still taken over,
// because an unrefreshed stamp is the only bound there is on a hung one.

import { chmodSync, mkdirSync, rmdirSync, rmSync, renameSync, statSync, readFileSync, writeFileSync, unlinkSync, utimesSync, existsSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { join, dirname, basename } from 'node:path';

export const REPORTS_LOCK = '.reports.lock';
// The per-area slice-writer lock rollup.mjs holds inline. Exported so a second per-area writer
// converges onto the identical path — two differently-named locks over one directory is no mutex.
export const ROLLUP_LOCK = '.rollup.lock';
export const DEFAULT_STALE_MS = 30 * 60 * 1000;

// The owner token file — load-bearing: it is the lock's identity for the compare-and-delete.
const OWNER = 'owner.json';

// ── observation ────────────────────────────────────────────────────────────────────────────────
// One read of everything that identifies a lock. Returns null when the lock is not held.
// `verdict: true` adds the holder's liveness (holderAlive, holderMatches — see holderVerdict); it
// is off by default because the compare-and-delete reads identity only and must stay microseconds.
export function observeLock(lockPath, { verdict = false, kill, liveStart } = {}) {
  const owner = readOwner(lockPath);
  let mtimeMs;
  try { mtimeMs = statSync(lockPath).mtimeMs; } catch { return null; }
  const now = Date.now();
  // Age from the token's own stamp when present; mtime is the fallback for a lock we never wrote.
  // BOTH are plausibility-checked, not merely finite — see plausibleStamp. When neither can be
  // believed the age is UNKNOWN (`null`), which is a third state and not a very large number.
  const at = plausibleStamp(owner && owner.at, now) ? owner.at
    : plausibleStamp(mtimeMs, now) ? mtimeMs
      : null;
  const o = { path: lockPath, owner, mtimeMs, at, ageMs: at === null ? null : Math.max(0, now - at) };
  return verdict ? { ...o, ...holderVerdict(owner, { kill, liveStart }) } : o;
}

// ── the holder's liveness ──────────────────────────────────────────────────────────────────────
// holderAlive:   true | false | 'unknown' — process.kill(pid, 0): ESRCH is dead, EPERM is alive
//                under another user, a zombie is dead, any other error is unknown.
// holderMatches: true | false | 'unknown' — the token's startedAt against the live pid's start.
//                false is pid reuse: the holder died and something else inherited its number.
// Only a token that names THIS host is probed: a pid means nothing across a network mount, and the
// pre-field format (no host) is the same case. Windows: kill(0) answers liveness; the start of
// another pid is not read there, so holderMatches is 'unknown' and the stamp-age rule bounds it.
// 'unknown' is never dead. A guess in the dead direction puts two writers in one critical section.
export function holderVerdict(owner, { kill = defaultKill, liveStart = defaultLiveStart } = {}) {
  const unknown = { holderAlive: 'unknown', holderMatches: 'unknown' };
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return unknown;
  if (typeof owner.host !== 'string' || owner.host !== hostname()) return unknown;
  let holderAlive;
  try { kill(owner.pid, 0); holderAlive = true; }
  catch (e) {
    const code = e && e.code;
    holderAlive = code === 'ESRCH' ? false : code === 'EPERM' ? true : 'unknown';
  }
  if (holderAlive !== true) return { holderAlive, holderMatches: 'unknown' };
  const live = liveStart(owner.pid); // { startMs: number|null, zombie: boolean } | null
  if (live && live.zombie) return { holderAlive: false, holderMatches: 'unknown' };
  if (!live || live.startMs === null || !plausibleStamp(owner.startedAt, Date.now())) return { holderAlive, holderMatches: 'unknown' };
  return { holderAlive, holderMatches: Math.abs(live.startMs - owner.startedAt) <= START_TOLERANCE_MS };
}

// The writer stamps `performance.timeOrigin`, whole seconds: no spawn at claim time,
// and it is the same number on Windows. The reader derives the live start from `ps -o etime=`
// (elapsed, [[dd-]hh:]mm:ss) — present on every POSIX ps, whole seconds, and free of the
// local-time parsing that `lstart` needs. So both sides are wall-clock starts and the tolerance
// covers a second of truncation on each, the gap between exec and Node's clock start, and the ps
// spawn's own latency on a loaded box — the direction a false mismatch fails in is the unsafe one.
// A reused pid's start is minutes to days from the token's, never within this window.
const START_TOLERANCE_MS = 5_000;
// fact: timeOrigin is wall time at start, as ps etime is; uptime() runs on a clock that stops while a Mac sleeps
export function ownStartMs() { return Math.round(performance.timeOrigin / 1000) * 1000; }
// fact: a fresh stamp was written by a live holder, so a pid-start mismatch under it is the probe lying, not reuse
// guard: longer than a holder's refresh interval (stale bound / 3), or a live stamp outlives the grace
export const REUSE_GRACE_MS = DEFAULT_STALE_MS / 2;
export function holderDead(o, graceMs = REUSE_GRACE_MS) {
  if (!o) return false;
  if (o.holderAlive === false) return true;
  return o.holderMatches === false && o.ageMs !== null && o.ageMs >= graceMs;
}
function defaultKill(pid, sig) { process.kill(pid, sig); }
// Windows has no ps. The process's creation time comes from CIM as Unix ms, the same "when did it
// start" ownStartMs() stamps. Windows keeps no zombies, so an empty answer is null.
// One PowerShell read costs about half a second and an acquirer asks every round, so our own pid
// answers from ownStartMs() and others are cached: a reused pid inside the window reads as the
// holder, which HOLDS (the safe direction) and leaves the stamp-age rule to bound it.
const START_CACHE_MS = 60_000;
const startCache = new Map();
function windowsLiveStart(pid) {
  if (pid === process.pid) return { startMs: ownStartMs(), zombie: false };
  const hit = startCache.get(pid);
  if (hit && Date.now() - hit.at < START_CACHE_MS) return hit.value;
  const value = readWindowsStart(pid);
  if (value) startCache.set(pid, { at: Date.now(), value });
  return value;
}
function readWindowsStart(pid) {
  let out;
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; if ($p -and $p.CreationDate) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true });
  } catch { return null; }
  const m = /^\s*(\d+)\s*$/.exec(out);
  return m ? { startMs: Number(m[1]), zombie: false } : null;
}
function defaultLiveStart(pid) {
  if (process.platform === 'win32') return windowsLiveStart(pid);
  const before = Date.now();
  let out;
  try {
    out = execFileSync('ps', ['-o', 'stat=,etime=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
  } catch { return null; }
  const m = /^\s*(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(out);
  if (!m) return null;
  const secs = ((Number(m[2] || 0) * 24 + Number(m[3] || 0)) * 3600) + Number(m[4]) * 60 + Number(m[5]);
  return { startMs: before - secs * 1000, zombie: m[1][0] === 'Z' };
}

// Tolerance for a stamp that reads slightly ahead of us — clock skew between two machines writing
// to one shared filesystem is ordinary and must not make a live lock unreadable.
const MAX_SKEW_MS = 5 * 60 * 1000;

// Could this number plausibly BE an acquisition time? `Number.isFinite` admits 0, and a zeroed
// stamp gives `Date.now() - 0`, an age of decades past any staleMs, so a LIVE lock would read as
// abandoned and be taken over. A zeroed field is a MISSING field, not an ancient one. Negatives and
// far-future values are rejected for the same reason: they are not times, and a stamp in the
// future yields a negative age that can never reach staleMs, so the lock becomes unbreakable.
function plausibleStamp(v, now) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= now + MAX_SKEW_MS;
}

function readOwner(lockPath) {
  try {
    const t = JSON.parse(readFileSync(join(lockPath, OWNER), 'utf8'));
    return t && typeof t === 'object' && typeof t.nonce === 'string' ? t : null;
  } catch { return null; }
}

// Same lock? The nonce is the identity when either side has a token; mtime only when neither does.
function sameLock(observed, current) {
  if (!observed || !current) return false;
  if (observed.owner || current.owner) {
    return !!(observed.owner && current.owner && observed.owner.nonce === current.owner.nonce);
  }
  return observed.mtimeMs === current.mtimeMs;
}

// ── the removal guard ──────────────────────────────────────────────────────────────────────────
// Removals are serialised (acquisitions are not — they can only land on a free path): a removal
// briefly frees the lock path, and a second remover on an older observation would rename away
// whatever got in. Held across pre-check → rename → verify → delete; microseconds.
const GUARD_SUFFIX = '.breaking';
const GUARD_GRACE_MS = 5_000;
const GUARD_ATTEMPTS = 25;

// Windows refuses to rename or remove a directory while any process holds a handle inside it (a
// waiter reading owner.json, a scanner). The refusal is transient, so it is retried; POSIX never retries.
const WIN_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WIN_BUSY_RETRY_MS = 2_000;
function retryBusy(fn) {
  if (process.platform !== 'win32') return fn();
  const until = Date.now() + WIN_BUSY_RETRY_MS;
  for (;;) {
    try { return fn(); } catch (e) { if (!WIN_BUSY.has(e && e.code) || Date.now() >= until) throw e; spin(2); }
  }
}

function takeGuard(guard) {
  for (let i = 0; i < GUARD_ATTEMPTS; i++) {
    try { mkdirSync(guard); return true; } catch { /* somebody is removing */ }
    // The one unguarded remove: anything past the grace is a corpse, and worst case is two
    // concurrent breakers.
    let age = Infinity;
    try { age = Date.now() - statSync(guard).mtimeMs; } catch { /* it just vanished */ }
    if (age >= GUARD_GRACE_MS) { try { rmdirSync(guard); } catch { /* another process cleared it */ } continue; }
    spin(2);
  }
  return false;
}

// ── the compare-and-delete ─────────────────────────────────────────────────────────────────────
// Remove the lock at `lockPath` ONLY if it is still the lock `observed` describes. The one removal
// path — stale takeover and ordinary release both go through it.
//
// Returns one of:
//   'broken'    the observed lock was removed (the normal outcome)
//   'moved'     it had already changed hands before we touched it — nothing removed
//   'busy'      another process is removing this lock right now — nothing removed
//   'lost'      the lock vanished between the check and the rename — nothing removed
//   'restored'  we moved a lock that was NOT the observed one and put it back where it was
//   'displaced' as 'restored', but the lock path had been re-taken so the moved copy was dropped
export function breakStaleLock(lockPath, observed) {
  const guard = `${lockPath}${GUARD_SUFFIX}`;
  if (!takeGuard(guard)) return 'busy';
  try { return removeObservedLock(lockPath, observed); }
  finally { try { retryBusy(() => rmdirSync(guard)); } catch { /* already cleared */ } }
}

function removeObservedLock(lockPath, observed) {
  // Under the guard this is a real check: nothing can change the lock path before the rename.
  if (!sameLock(observed, observeLock(lockPath))) return 'moved';

  // A unique staging name, so the rename can only fail because the SOURCE is gone (past retryBusy).
  const staged = `${lockPath}.break-${process.pid}-${randomBytes(6).toString('hex')}`;
  try { retryBusy(() => renameSync(lockPath, staged)); } catch { return 'lost'; }

  // `staged` is unreachable by any acquirer — the delete targets a path nobody can acquire.
  if (!sameLock(observed, observeLock(staged))) {
    // Unreachable while the guard holds; kept for the degraded case — restore, never delete a live holder's.
    try { renameSync(staged, lockPath); return 'restored'; } catch { /* lockPath was re-taken */ }
    removeLockDir(staged);
    return 'displaced';
  }
  removeLockDir(staged);
  return 'broken';
}

// Only ever called on a path NOBODY CAN ACQUIRE — a `.break-*` stage, or a failed `.new-*` staging
// dir. The live lock path is never deleted in place: removeObservedLock() renames it under the
// guard first, which is what makes release an atomic compare-and-delete.
//
// maxRetries on the recursive fallback is the NTFS lingering-handle window: rmdirSync right after
// unlinkSync can report ENOTEMPTY while the unlinked file's handle is still closing. The debris is
// under a name no claimer is waiting on, so retrying costs nobody anything.
function removeLockDir(p) {
  try { unlinkSync(join(p, OWNER)); } catch { /* absent */ }
  try { retryBusy(() => rmdirSync(p)); return true; } catch { /* gone already, or debris inside */ }
  // A hand-made lock dir may hold more than owner.json; bounded to the `<lock>.break-*` staging path.
  try { rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); return true; } catch { return false; }
}

// ── acquisition ────────────────────────────────────────────────────────────────────────────────
// Synchronous throughout (`attempts > 1` = busy-wait retry, for synchronous request handlers).
// Returns { ok:true, path, token, release, refresh } or
// { ok:false, path, heldFor, holder, holderAlive, holderMatches }; never exits.
export function acquireLock(lockPath, {
  staleMs = DEFAULT_STALE_MS,
  label = 'writer',
  attempts = 1,           // 1 = single shot (abort/skip callers); >1 = synchronous busy-wait
  spinMs = 20,
  releaseOnExit = false,  // process-lifetime holders only — a per-call holder would leak listeners
  onStale = null,         // (ageMs, holder, path, observed) => void; the caller owns how loud a takeover is
  kill, liveStart,        // probe seams for holderVerdict; tests only
} = {}) {
  const rounds = Math.max(1, attempts | 0);
  let heldFor = 0;
  let holder = null;
  let holderAlive = 'unknown';
  let holderMatches = 'unknown';
  const probe = { verdict: true, kill, liveStart };

  for (let round = 0; round < rounds; round++) {
    const got = claim(lockPath, label, releaseOnExit);
    if (got) return got;

    const observed = observeLock(lockPath, probe);
    if (!observed) continue; // released between our failed claim and our stat — go straight round again

    // guard: `ageMs === null` is NOT a takeover licence; stealing a live lock corrupts the store, a skipped cycle recovers
    // guard: a dead holder (ESRCH, zombie, mismatched start past REUSE_GRACE_MS) is stale at any age; unknown keeps the stamp rule
    const dead = holderDead(observed);
    if (dead || (observed.ageMs !== null && observed.ageMs >= staleMs)) {
      if (onStale) onStale(observed.ageMs, observed.owner, lockPath, observed);
      breakStaleLock(lockPath, observed);
      const after = claim(lockPath, label, releaseOnExit); // the takeover IS the acquisition
      if (after) return after;
      const now = observeLock(lockPath, probe); // somebody else won the lock we freed
      heldFor = now ? now.ageMs : 0;
      holder = now ? now.owner : null;
      holderAlive = now ? now.holderAlive : 'unknown';
      holderMatches = now ? now.holderMatches : 'unknown';
    } else {
      heldFor = observed.ageMs; // may be null — an unreadable age, which callers must render as such
      holder = observed.owner;
      holderAlive = observed.holderAlive;
      holderMatches = observed.holderMatches;
    }
    if (round + 1 < rounds) spin(spinMs);
  }
  return { ok: false, path: lockPath, heldFor, holder, holderAlive, holderMatches };
}

function occupiedByNonDirectory(p) {
  try { return !lstatSync(p).isDirectory(); } catch { return false; }
}

// Assemble the lock in a private staging path, swap in with ONE rename — the rename is the
// test-and-set (ENOTEMPTY against a populated lock), and the lock is never seen half-built or
// momentarily empty (an empty dir is tokenless AND a legal rename target).
function claim(lockPath, label, releaseOnExit) {
  const token = { pid: process.pid, nonce: randomBytes(12).toString('hex'), at: Date.now(), label, host: hostname(), startedAt: ownStartMs() };
  const staging = `${lockPath}.new-${process.pid}-${randomBytes(6).toString('hex')}`;
  try { mkdirSync(dirname(lockPath), { recursive: true }); } catch { /* already there, or unwritable — the mkdir below reports it */ }
  mkdirSync(staging);
  try {
    writeFileSync(join(staging, OWNER), JSON.stringify(token));
    // Mtime refresh on acquisition — stamped explicitly so a taken-over lock reads fresh.
    const s = token.at / 1000;
    try { utimesSync(staging, s, s); } catch { /* best effort: the token carries `at` regardless */ }
    // Windows renames a directory over a regular file where POSIX refuses with ENOTDIR.
    if (process.platform === 'win32' && occupiedByNonDirectory(lockPath)) throw Object.assign(new Error(`${lockPath} is not a directory`), { code: 'ENOTDIR' });
    renameSync(staging, lockPath);
  } catch (e) {
    const stagingRemoved = removeLockDir(staging);
    // WINDOWS CONTENTION ARRIVES AS EPERM, AND ERRNO CANNOT SEPARATE IT FROM A WRITE REFUSAL.
    //
    // Renaming a staging directory onto a POPULATED lock directory returns ENOTEMPTY on POSIX and
    // **EPERM** on Windows. Adding EPERM/EACCES to the accepted set is WRONG: a read-only parent
    // directory yields those same codes, and reporting that as `busy` tells an operator to "try
    // again" about a condition retrying cannot clear (lock-timestamp-plausibility.test.mjs keeps
    // the two apart).
    //
    // So the discriminator is not errno, which is ambiguous here, but the FILESYSTEM, which is not:
    // contention means the lock directory EXISTS because somebody installed it. A write refusal
    // means it does not exist and we were not permitted to create it. Checked at the moment of
    // failure, which is the only moment the answer is meaningful.
    //
    // That misses one ordering: the holder releases between our failed rename and the existsSync.
    // This claim made and removed its staging dir in the same parent, so the parent accepts writes
    // and a Windows EPERM there was contention, since released.
    const releasedContention = process.platform === 'win32' && e && e.code === 'EPERM' && stagingRemoved;
    const contended = e && (e.code === 'ENOTEMPTY' || e.code === 'EEXIST' || existsSync(lockPath) || releasedContention);
    if (!contended) throw e;  // a real filesystem failure — unavailable, not busy
    return null;              // someone else holds it
  }
  return handle(lockPath, token, releaseOnExit);
}

function handle(lockPath, token, releaseOnExit) {
  // The identity presented at release — from the installed token, never re-read from disk.
  const mine = { path: lockPath, owner: token, mtimeMs: null, at: token.at, ageMs: 0 };
  let released = false;
  let onExit = null;
  const release = () => {
    if (released) return;
    released = true;
    if (onExit) { try { process.off('exit', onExit); } catch { /* nothing registered */ } }
    // Identity-checked release — a taken-over holder must not delete its successor's lock.
    breakStaleLock(lockPath, mine);
  };
  if (releaseOnExit) { onExit = () => { try { release(); } catch { /* exiting anyway */ } }; process.on('exit', onExit); }
  // Re-stamp `at` so a long hold never reads stale; nonce and startedAt are the identity and stay.
  // Under the removal guard: a breaker between the identity check and the write would otherwise
  // rename the lock away, install a successor, and have its token overwritten by this one.
  // -> { ok:true, at } | { ok:false, reason: 'released' | 'busy' | 'lost' }
  const refresh = () => {
    if (released) return { ok: false, reason: 'released' };
    const guard = `${lockPath}${GUARD_SUFFIX}`;
    if (!takeGuard(guard)) return { ok: false, reason: 'busy' };
    try {
      if (!sameLock(mine, observeLock(lockPath))) return { ok: false, reason: 'lost' };
      token.at = Date.now();
      writeAtomic(join(lockPath, OWNER), JSON.stringify(token));
      const s = token.at / 1000;
      try { utimesSync(lockPath, s, s); } catch { /* best effort: the token carries `at` regardless */ }
      mine.at = token.at;
      return { ok: true, at: token.at };
    } finally { try { retryBusy(() => rmdirSync(guard)); } catch { /* already cleared */ } }
  };
  return { ok: true, path: lockPath, token, release, refresh };
}

// Synchronous busy-wait, deliberate: the callers are synchronous, nothing to await. Keep it short.
//
// Not `Atomics.wait(buf, 0, 0, ms)`, though it would not pin a core the way this burn does: as the
// sleep here it hangs bin/test/touch-chain.test.mjs reproducibly, for a reason not yet explained,
// and it is no more precise than the burn at these durations. Explain that hang before switching.
function spin(ms) { const until = Date.now() + ms; while (Date.now() < until) { /* spin */ } }

// One rendering of a hold age, so no caller has to decide on its own what to say about an age it
// does not have. `null` is not zero: an operator told "0s old" about an unreadable stamp has been
// told a measurement that was never taken.
export function describeAge(ms) {
  return (ms === null || ms === undefined) ? 'age unknown' : `${Math.round(ms / 1000)}s old`;
}

// ── the three-outcome acquire ───────────────────────────────────────────────────────────────────
// acquireLock THROWS on a real filesystem failure (ENOSPC, EACCES, EROFS) instead of reporting the
// lock busy — see claim()'s rethrow — and that is the right direction: a full disk is not
// contention, and a {ok:false} there would invite a caller to retry forever against a condition no
// amount of retrying clears. But a request handler still has to answer, and a handler written for
// two outcomes lets the throw escape past the branch that renders contention.
//
// So there is a THIRD outcome rather than a fold into the second. `unavailable` is not `busy`: a
// caller that renders them the same way tells an operator to "try again" about a disk that will be
// just as full next time.
export function acquireLockOrReason(lockPath, opts) {
  try {
    const got = acquireLock(lockPath, opts);
    if (got.ok) return { ok: true, lock: got };
    return { ok: false, reason: 'busy', holder: got.holder, heldFor: got.heldFor };
  } catch (e) {
    // Deliberately NOT swallowed into a boolean — the code is what tells an operator whether to
    // free disk, fix a mount, or look at permissions.
    return { ok: false, reason: 'unavailable', code: (e && e.code) || null, message: (e && e.message) || String(e) };
  }
}

// ── operator surface ───────────────────────────────────────────────────────────────────────────
// Read-only. `stale` uses the same threshold acquisition does, so what an operator is told matches
// what the next acquirer will actually do.
export function inspectLock(lockPath, { staleMs = DEFAULT_STALE_MS, kill, liveStart } = {}) {
  const o = observeLock(lockPath, { verdict: true, kill, liveStart });
  if (!o) return { held: false, path: lockPath, ageMs: null, ageKnown: true, stale: false, holder: null, holderAlive: 'unknown', holderMatches: 'unknown' };
  // `ageKnown:false` separates "not held" from "held, age unreadable"; both carry ageMs null, and "0s old" would be invented
  const dead = holderDead(o);
  return {
    held: true, path: lockPath, ageMs: o.ageMs, ageKnown: o.ageMs !== null,
    stale: dead || (o.ageMs !== null && o.ageMs >= staleMs), holder: o.owner,
    holderAlive: o.holderAlive, holderMatches: o.holderMatches,
  };
}

// Break a lock regardless of age — the impatient operator path. Still a compare-and-delete: it
// removes the lock it just observed, never "whatever is at that path by now".
export function forceReleaseLock(lockPath) {
  const o = observeLock(lockPath);
  if (!o) return { released: false, path: lockPath, reason: 'no lock present' };
  const outcome = breakStaleLock(lockPath, o);
  if (outcome === 'broken' || outcome === 'displaced') return { released: true, path: lockPath };
  return { released: false, path: lockPath, reason: `the lock changed hands while it was being released (${outcome})` };
}

// ── the root-wide reports lock (policy layer) ──────────────────────────────────────────────────
// Single shot (contention = skip this cycle), held for the life of the process. `lockName` lets a
// per-area caller converge onto ROLLUP_LOCK instead of a second lock rollup never checks.
export function takeReportsLock(reportsRoot, { staleMs = DEFAULT_STALE_MS, label = 'writer', lockName = REPORTS_LOCK } = {}) {
  const path = join(reportsRoot, lockName);
  return acquireLock(path, {
    staleMs, label, releaseOnExit: true,
    onStale: (ageMs, holder, p, o) => console.error(`[lock] taking over a stale reports lock (${describeAge(ageMs)}, holder pid ${holder ? holder.pid : '?'} alive: ${o.holderAlive}) at ${p}`),
  });
}

// Crash-safe write: sibling temp file + rename — a reader sees the whole old file or the whole new one.
// `mode` is applied to the temp file before the rename (create-time mode is umask-masked), so the
// target never exists with the wrong mode — a git hook briefly non-executable is silently skipped.
export function writeAtomic(path, data, { mkdir = false, mode } = {}) {
  if (mkdir) mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, data);
    if (mode !== undefined) chmodSync(tmp, mode);
    retryBusy(() => renameSync(tmp, path));
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch (cleanup) { e.cleanup = cleanup; }
    throw e;
  }
}
