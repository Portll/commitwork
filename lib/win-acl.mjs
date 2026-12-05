// Who can open a file on Windows, where every unix mode reads 0666 and says nothing: its owner and
// its DACL, read by SID through Windows PowerShell's Get-Acl, so no account name or locale enters a
// verdict. A file is ours when this user owns it and no allow ACE gives a principal other than this
// user, SYSTEM or Administrators the access asked about. A check that cannot run is a refusal.
// Verdicts are cached per path until its stat changes: a change to the owner or DACL moves ctime.
// Off Windows nothing here runs.

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const TRUSTED = new Set([SYSTEM, ADMINISTRATORS]);
const NAMES = { 'S-1-1-0': 'Everyone', 'S-1-5-11': 'Authenticated Users', 'S-1-5-32-545': 'Users', 'S-1-5-32-546': 'Guests',
  'S-1-5-4': 'Interactive', 'S-1-5-2': 'Network', 'S-1-5-7': 'Anonymous', 'S-1-3-0': 'Creator Owner', 'S-1-3-4': 'Owner Rights' };

const GENERIC_ALL = 0x10000000;
// ReadData/ListDirectory and GENERIC_READ.
export const READ = 0x1 | 0x80000000 | GENERIC_ALL;
// WriteData, AppendData, DeleteChild, DELETE, WRITE_DAC, WRITE_OWNER and GENERIC_WRITE.
export const WRITE = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | GENERIC_ALL;

const TIMEOUT_MS = 20_000;
const systemRoot = () => process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
const powershell = () => join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Paths arrive in CW_ACL_PATHS as JSON, so none is ever parsed as script.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$sid = [System.Security.Principal.SecurityIdentifier]',
  '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  // Windows PowerShell emits a JSON array as one object; assigned first, foreach walks its items.
  '$paths = ConvertFrom-Json $env:CW_ACL_PATHS',
  '$files = @(foreach ($p in $paths) {',
  '  $acl = Get-Acl -LiteralPath $p',
  '  $aces = @(foreach ($r in $acl.GetAccessRules($true, $true, $sid)) {',
  "    @{ sid = $r.IdentityReference.Value; allow = ($r.AccessControlType -eq 'Allow'); mask = [int64]$r.FileSystemRights;",
  '       inheritOnly = (([int]$r.PropagationFlags -band 2) -ne 0) } })',
  '  @{ owner = $acl.GetOwner($sid).Value; aces = $aces } })',
  'ConvertTo-Json -InputObject @{ me = $me; files = $files } -Depth 5 -Compress',
].join('\n');

/** Runs SCRIPT over paths: { ok: true, me, files: [{ owner, aces }] } in order, or { ok: false, why }. */
export function readAcls(paths, { run = spawnSync } = {}) {
  const r = run(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
  { env: { ...process.env, CW_ACL_PATHS: JSON.stringify(paths) }, encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { ok: false, why: `Get-Acl did not run (${r.error.code || r.error.message})` };
  if (r.status !== 0) return { ok: false, why: `Get-Acl exited ${r.status}: ${String(r.stderr ?? '').trim().split('\n')[0].slice(0, 200)}` };
  try {
    const out = JSON.parse(r.stdout);
    const files = [out.files].flat().filter(Boolean).map((f) => ({ owner: f.owner, aces: [f.aces].flat().filter(Boolean) }));
    if (typeof out.me !== 'string' || files.length !== paths.length) throw new Error('unexpected shape');
    return { ok: true, me: out.me, files };
  } catch (e) {
    return { ok: false, why: `Get-Acl answered something unreadable (${e.message})` };
  }
}

const named = (sid) => (NAMES[sid] ? `${NAMES[sid]} (${sid})` : sid);

/** Why `facts` (one file's { owner, aces }) is not ours, or null. `access` is READ, WRITE or both. */
export function aclWhy(facts, me, { kind, access }) {
  if (facts.owner !== me) return `${kind} is owned by ${named(facts.owner)}, not this user (${me})`;
  for (const ace of facts.aces) {
    if (!ace.allow || ace.inheritOnly || ace.sid === me || TRUSTED.has(ace.sid)) continue;
    const mask = Number(ace.mask) >>> 0;
    if (mask & access) return `${kind} grants ${named(ace.sid)} ${mask & READ & access ? 'read' : 'write'} access`;
  }
  return null;
}

const cache = new Map();
const keyOf = (path) => { const s = statSync(path); return `${path}\0${s.ino}\0${s.size}\0${s.mtimeMs}\0${s.ctimeMs}\0${s.birthtimeMs}`; };

/**
 * The first refusal among entries ([{ path, kind, access }]) as a string, or null when each is ours.
 * One PowerShell run covers the entries not cached. Fails closed.
 */
export function windowsAclRefusal(entries, { run } = {}) {
  let keys;
  try { keys = entries.map((e) => keyOf(e.path)); } catch (e) { return `${entries[0]?.kind ?? 'a path'} cannot be read (${e.code || e.message})`; }
  const missing = entries.filter((_, i) => !cache.has(keys[i]));
  if (missing.length) {
    const r = readAcls(missing.map((e) => e.path), { run });
    if (!r.ok) return `the access list of ${missing[0].kind} could not be read, so it is refused (${r.why})`;
    if (cache.size > 512) cache.clear();
    missing.forEach((e) => cache.set(keys[entries.indexOf(e)], { me: r.me, facts: r.files[missing.indexOf(e)] }));
  }
  for (let i = 0; i < entries.length; i++) {
    const { me, facts } = cache.get(keys[i]);
    const why = aclWhy(facts, me, entries[i]);
    if (why) return why;
  }
  return null;
}

let mine = null;
/** This user's SID, from whoami.exe. Throws when it cannot be read. */
export function currentSid() {
  if (mine) return mine;
  const r = spawnSync(join(systemRoot(), 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(String(r.stdout ?? ''))?.[1];
  if (!sid) throw new Error(`cannot read this user's SID (whoami ${r.error?.code ?? `exited ${r.status}`})`);
  return (mine = sid);
}

/**
 * Gives path a protected DACL of this user, SYSTEM and Administrators alone: the Windows form of
 * chmod 600 (700 for a directory, whose entries inherit it). A no-op off Windows. Throws on failure.
 */
export function restrictToOwner(path, { dir = false } = {}) {
  if (process.platform !== 'win32') return;
  const grant = (sid) => `*${sid}:${dir ? '(OI)(CI)' : ''}F`;
  const icacls = (args) => {
    const r = spawnSync(join(systemRoot(), 'System32', 'icacls.exe'), [path, ...args], { encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true });
    if (r.error || r.status !== 0) throw new Error(`cannot restrict ${path} to its owner (icacls ${r.error?.code ?? `exited ${r.status}`}: ${String(r.stdout ?? '').trim().slice(0, 200)})`);
  };
  // /reset drops explicit ACEs; /inheritance:r then drops the inherited ones it brought back.
  icacls(['/reset']);
  icacls(['/inheritance:r', '/grant:r', grant(currentSid()), grant(SYSTEM), grant(ADMINISTRATORS)]);
}
