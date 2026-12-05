// A fake CLI written as node code, for win32, where CreateProcess cannot run a shebang script.
// It is a script beside a .cmd shim; products reach the shim through lib/win-spawn.mjs.
import { chmodSync, copyFileSync, linkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Writes `js` as the fake `name` in `dir` and returns the path to run. `ext` 'cjs' for require(). */
export function writeNodeFake(dir, name, js, { ext = 'mjs' } = {}) {
  const script = join(dir, `${name}.${ext}`);
  writeFileSync(script, js);
  if (process.platform === 'win32') {
    const shim = join(dir, `${name}.cmd`);
    writeFileSync(shim, `@"${process.execPath}" "${script}" %*\r\n`);
    return shim;
  }
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(p, 0o755);
  return p;
}

/**
 * A fake that is an .exe, for products that refuse to send their arguments through cmd.exe: node
 * itself under `name`.exe, running `js` from a preload and exiting before any script loads. Only a
 * process started as `name`.exe runs it, so the preload is inert in every other node that inherits
 * NODE_OPTIONS. Returns { file, env } to put in the product's environment.
 */
export function writeExeFake(dir, name, js) {
  const exe = join(dir, `${name}.exe`);
  try { linkSync(process.execPath, exe); } catch { copyFileSync(process.execPath, exe); }
  const pre = join(dir, `${name}-preload.mjs`);
  writeFileSync(pre, `if (/[\\\\/]${name}\\.exe$/i.test(process.execPath)) {\n${js}\nprocess.exit(process.exitCode ?? 0);\n}\n`);
  return { file: exe, env: { NODE_OPTIONS: `--import=${JSON.stringify(pathToFileURL(pre).href)}` } };
}
