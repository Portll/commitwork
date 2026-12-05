// A stand-in for the runner the MCP server spawns as `node`, for the run_checks suites.
// POSIX: a sh script named node, first on PATH. Windows can run no script there, and spawn('node')
// looks only for node.exe, so the real node runs with NODE_OPTIONS importing a hook that plays the
// stand-in when the script is bin/commitwork.mjs and steps aside for every other script.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * sh: the POSIX script body. js: the same behaviour as module code, with `args` the runner's argv
 * (the script path first, as sh's "$@"); it must end the process. Returns the env to start the
 * server with.
 */
export function fakeNode(dir, { sh, js }) {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') {
    writeFileSync(join(dir, 'node'), `#!/bin/sh\n${sh}\n`);
    chmodSync(join(dir, 'node'), 0o755);
    return { PATH: `${dir}${delimiter}${process.env.PATH}` };
  }
  const hook = join(dir, 'fake-node-hook.mjs');
  writeFileSync(hook, [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'if (/[\\\\/]bin[\\\\/]commitwork\\.mjs$/.test(process.argv[1] || \'\')) {',
    '  const args = process.argv.slice(1);',
    js,
    '}',
    '',
  ].join('\n'));
  const opt = `--import=${JSON.stringify(pathToFileURL(hook).href)}`;
  return { NODE_OPTIONS: process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ${opt}` : opt };
}
