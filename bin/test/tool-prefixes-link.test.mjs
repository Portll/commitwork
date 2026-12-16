// A tool on PATH that is a link into another directory (how pipx installs zizmor) is readable in the
// sandbox through both the directory that holds the link and the directory the link points into.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { toolPrefixes } from '../commitwork.mjs';

// toolPrefixes feeds the host sandbox's binds, and that sandbox exists only on darwin and linux.
const POSIX = { skip: process.platform === 'win32' && 'the host sandbox and its tool binds exist only on darwin and linux' };

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cw-tool-link-')));
after(() => rmSync(TMP, { recursive: true, force: true }));

function withPath(dir, fn) {
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${saved}`;
  try { return fn(); } finally { process.env.PATH = saved; }
}

test('a linked tool grants the link directory and the target prefix, and a plain tool only its prefix', POSIX, () => {
  const home = join(TMP, 'home');
  const tools = join(home, '.cache', 'commitwork-tools');
  const venvBin = join(tools, 'pipx', 'venvs', 'cw-linked-tool', 'bin');
  const bin = join(tools, 'bin');
  mkdirSync(venvBin, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(venvBin, 'cw-linked-tool'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(venvBin, 'cw-linked-tool'), 0o755);
  symlinkSync(join(venvBin, 'cw-linked-tool'), join(bin, 'cw-linked-tool'));
  writeFileSync(join(bin, 'cw-plain-tool'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'cw-plain-tool'), 0o755);

  withPath(bin, () => {
    assert.deepEqual(toolPrefixes({ requires: { tools: ['cw-linked-tool'] } }, home),
      [join(tools, 'pipx', 'venvs', 'cw-linked-tool'), bin]);
    assert.deepEqual(toolPrefixes({ requires: { tools: ['cw-plain-tool'] } }, home), [tools]);
  });
});

test('a link whose directory is the home directory grants no more than before', POSIX, () => {
  const home = join(TMP, 'home2');
  const target = join(TMP, 'opt', 'thing', 'bin');
  mkdirSync(target, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(target, 'cw-home-linked'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(target, 'cw-home-linked'), 0o755);
  symlinkSync(join(target, 'cw-home-linked'), join(home, 'cw-home-linked'));
  withPath(home, () => {
    assert.deepEqual(toolPrefixes({ requires: { tools: ['cw-home-linked'] } }, home), [join(TMP, 'opt', 'thing')]);
  });
});
