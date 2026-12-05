// bin/setup.mjs re-plans when an install brings a package manager with it.
//
// When brew installs cargo and composer, cargo-audit, psalm and phpcs-security-audit must not stay
// missing until a second `setup --yes`, so managers are re-detected after an install. These cases
// run setup as a child process against a stub PATH
// and a stub catalogue (CW_INSTALL_CATALOG): nothing real is installed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeNodeFake } from '../../lib/test/lib/node-fake.mjs';

const SETUP = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'setup.mjs');

// `<manager> install <name>` (or `cargo install <name> --locked`) writes another copy of this
// script as <name>, so an installed manager can install in turn.
const STUB = `#!/bin/sh
[ "$1" = install ] || exit 0
cp "$0" "$(dirname "$0")/$2"
`;

// win32 setup consults scoop, not brew, and runs .cmd shims; the stub is a .cmd over this node script.
const WIN = process.platform === 'win32';
const STUB_JS = `import { copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const [verb, name] = process.argv.slice(2);
const dir = dirname(fileURLToPath(import.meta.url));
if (verb === 'install') copyFileSync(join(dir, 'scoop.cmd'), join(dir, name + '.cmd'));
`;

function rig(t, tools) {
  const d = mkdtempSync(join(tmpdir(), 'cw-setup-replan-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const bin = join(d, 'bin');
  mkdirSync(bin);
  if (WIN) writeNodeFake(bin, 'scoop', STUB_JS);
  else { writeFileSync(join(bin, 'brew'), STUB); chmodSync(join(bin, 'brew'), 0o755); }
  writeFileSync(join(d, 'catalog.json'), JSON.stringify({ tools }));
  const sys = process.env.SystemRoot || 'C:\\Windows';
  const env = WIN
    ? { PATH: [bin, join(sys, 'System32')].join(delimiter), PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD', SystemRoot: sys, HOME: join(d, 'home'), USERPROFILE: join(d, 'home'), CW_INSTALL_CATALOG: join(d, 'catalog.json') }
    : { PATH: `${bin}:/usr/bin:/bin`, HOME: join(d, 'home'), CW_INSTALL_CATALOG: join(d, 'catalog.json') };
  const run = (args) => execFileSync(process.execPath, [SETUP, ...args], { encoding: 'utf8', env });
  return { bin, run };
}

// `cargo` must be a manager setup knows; the stub PATH holds no real one.
const TOOLS = {
  cargo: { why: 'a manager brew installs', brew: 'cargo', scoop: 'cargo', url: 'https://example.invalid/cargo' },
  'zz-audit': { why: 'installable only by cargo', cargo: 'cargo install zz-audit --locked', url: 'https://example.invalid/zz-audit' },
};

test('a tool whose manager arrives during the run is installed in the same --yes run', (t) => {
  const { bin, run } = rig(t, TOOLS);
  const out = run(['--yes']);
  const ext = WIN ? '.cmd' : '';
  assert.ok(existsSync(join(bin, `cargo${ext}`)), out);
  assert.ok(existsSync(join(bin, `zz-audit${ext}`)), `zz-audit waited for a second run:\n${out}`);
  assert.match(out, /installed: cargo, zz-audit/);
});

test('the catalogue is read from CW_INSTALL_CATALOG at call time', (t) => {
  const { run } = rig(t, { zzonly: { why: 'stub', brew: 'zzonly', url: 'https://example.invalid' } });
  const out = run([]);
  assert.match(out, /scanner toolchain: 0\/1 present/);
  assert.match(out, /zzonly/);
});
