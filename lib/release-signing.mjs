// Publisher-signature verification for a pinned release asset (bin/setup.mjs's `release` channel).
//
// A sha256 pin proves the bytes are the ones catalogued; it does not prove who published them, and
// the pin itself was taken on trust the day it was written. goreleaser-built tools sign their
// checksums file with cosign keyless (Fulcio certificate bound to the GitHub Actions workflow that
// cut the release), so the asset's hash in that signed file is a second witness with a different
// failure mode from our pin. A release that declares `signing.kind: "cosign-checksums"` installs only
// when both witnesses agree. `cosign-blob` is the other shape publishers use: each asset carries
// its own `<asset>.sig` and `<asset>.cert` (opengrep signs every binary it releases this way), so
// cosign verifies the downloaded bytes themselves and the pin is the second witness. Declaring
// `none` records a measured absence (gitleaks v8.30.1 ships
// checksums.txt with no .sig/.pem and no GitHub attestation), which is reported, never upgraded to a
// pass. An undeclared block is undetermined and is reported as such — the catalogue gate, not the
// installer, is what refuses to ship one.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';
export const SIGNING_KINDS = ['cosign-checksums', 'cosign-blob', 'none'];

export const cosignBin = () => process.env.CW_COSIGN_BIN || 'cosign';

export function signingKind(spec) {
  const k = spec?.signing?.kind;
  return SIGNING_KINDS.includes(k) ? k : 'undeclared';
}

/** The three sibling assets a cosign-checksums block needs, by their names on the release. */
export function signingAssets(signing) {
  const c = signing.checksums;
  return { checksums: c, signature: `${c}.sig`, certificate: `${c}.pem` };
}

export function cosignArgv(signing, dir) {
  const a = signingAssets(signing);
  return [cosignBin(), 'verify-blob',
    '--certificate', join(dir, a.certificate),
    '--signature', join(dir, a.signature),
    '--certificate-identity-regexp', signing.identity,
    '--certificate-oidc-issuer', signing.issuer,
    join(dir, a.checksums)];
}

/** The two sibling assets a cosign-blob block needs for `asset`, by their names on the release. */
export function blobSigningAssets(asset) {
  return { signature: `${asset}.sig`, certificate: `${asset}.cert` };
}

export function cosignBlobArgv(signing, dir, asset) {
  const a = blobSigningAssets(asset);
  return [cosignBin(), 'verify-blob',
    '--certificate', join(dir, a.certificate),
    '--signature', join(dir, a.signature),
    '--certificate-identity-regexp', signing.identity,
    '--certificate-oidc-issuer', signing.issuer,
    join(dir, asset)];
}

/** The hex digest a goreleaser checksums file states for `asset`, or null when it has no line for it. */
export function checksumFor(text, asset) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (m && m[2] === asset) return m[1];
  }
  return null;
}

const refused = (reason) => ({ ok: false, reason });

/**
 * -> { ok: true, tier: 'cosign' | 'sha256', detail } | { ok: false, reason }
 * `fetchAsset(name)` resolves to the bytes of a sibling release asset. `sha256` is the pinned digest
 * the caller has already matched against the downloaded bytes, and `bytes`, when given, are those
 * bytes: cosign-blob verifies them as they are rather than fetching the asset a second time.
 */
export async function verifyReleaseSignature({ spec, asset, sha256, fetchAsset, bytes = null, spawn = spawnSync }) {
  const kind = signingKind(spec);
  if (kind === 'undeclared') return { ok: true, tier: 'sha256', detail: 'publisher signature: undeclared in the catalogue (undetermined)' };
  const signing = spec.signing;
  if (kind === 'none') return { ok: true, tier: 'sha256', detail: `publisher signature: none published (checked ${signing.checkedAt || 'undated'})` };
  if (kind === 'cosign-blob' ? !signing.identity || !signing.issuer : !signing.checksums || !signing.identity || !signing.issuer) {
    return refused(kind === 'cosign-blob' ? 'signing block is missing identity or issuer' : 'signing block is missing checksums, identity or issuer');
  }
  const probe = spawn(cosignBin(), ['version'], { stdio: 'ignore' });
  if (probe.error || probe.status !== 0) return refused(`release is cosign-signed and ${cosignBin()} is not installed (brew install cosign; winget install Sigstore.Cosign; scoop install cosign)`);
  if (kind === 'cosign-blob') return verifyBlob({ signing, asset, sha256, fetchAsset, bytes, spawn });
  const names = signingAssets(signing);
  const dir = mkdtempSync(join(tmpdir(), 'cw-release-signing-'));
  try {
    for (const name of Object.values(names)) {
      let buf;
      try { buf = await fetchAsset(name); } catch (e) { return refused(`could not fetch ${name} — ${e.message}`); }
      writeFileSync(join(dir, name), buf);
    }
    const argv = cosignArgv(signing, dir);
    const r = spawn(argv[0], argv.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error) return refused(`cosign could not run — ${r.error.message}`);
    if (r.status !== 0) return refused(`cosign verify-blob exit ${r.status} — ${String(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
    const signed = checksumFor(readFileSync(join(dir, names.checksums), 'utf8'), asset);
    if (!signed) return refused(`signed ${names.checksums} has no line for ${asset}`);
    if (signed !== sha256) return refused(`signed checksum ${signed} disagrees with the pinned ${sha256}`);
    return { ok: true, tier: 'cosign', detail: `publisher signature verified: cosign keyless, identity ${signing.identity}` };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function verifyBlob({ signing, asset, sha256, fetchAsset, bytes, spawn }) {
  const dir = mkdtempSync(join(tmpdir(), 'cw-release-signing-'));
  try {
    for (const name of Object.values(blobSigningAssets(asset))) {
      let buf;
      try { buf = await fetchAsset(name); } catch (e) { return refused(`could not fetch ${name} — ${e.message}`); }
      writeFileSync(join(dir, name), buf);
    }
    let body = bytes;
    if (!body) { try { body = await fetchAsset(asset); } catch (e) { return refused(`could not fetch ${asset} — ${e.message}`); } }
    // The bytes cosign verifies must be the bytes the pin matched, or the two witnesses speak of different files.
    const got = createHash('sha256').update(body).digest('hex');
    if (got !== sha256) return refused(`the bytes to verify hash to ${got}, not the pinned ${sha256}`);
    writeFileSync(join(dir, asset), body);
    const argv = cosignBlobArgv(signing, dir, asset);
    const r = spawn(argv[0], argv.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error) return refused(`cosign could not run — ${r.error.message}`);
    if (r.status !== 0) return refused(`cosign verify-blob exit ${r.status} — ${String(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
    return { ok: true, tier: 'cosign', detail: `publisher signature verified: cosign keyless on the asset itself, identity ${signing.identity}` };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
