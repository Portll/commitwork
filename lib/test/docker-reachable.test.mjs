import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, linkSync, copyFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dockerReachable, resolveDocker } from '../docker-reachable.mjs';

const WIN = process.platform === 'win32';
// On Windows the product resolves docker.exe: an empty one where the probe is injected, and node
// itself under that name where it runs, made to hang by a preload (hangingDocker).
const fakeDocker = (script) => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-fake-docker-'));
  if (WIN) { writeFileSync(join(dir, 'docker.exe'), ''); return dir; }
  writeFileSync(join(dir, 'docker'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, 'docker'), 0o755);
  return dir;
};
const hangingDocker = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-fake-docker-'));
  const exe = join(dir, 'docker.exe');
  try { linkSync(process.execPath, exe); } catch { copyFileSync(process.execPath, exe); }
  // The preload reaches the node that calls dockerReachable too; only docker.exe hangs.
  writeFileSync(join(dir, 'hang.mjs'), 'if (/docker\\.exe$/i.test(process.execPath)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);\n');
  return { dir, env: { NODE_OPTIONS: `--import=${JSON.stringify(pathToFileURL(join(dir, 'hang.mjs')).href)}` } };
};
const scene = (script) => {
  const bin = fakeDocker(script);
  return { bin, env: { PATH: bin, CW_DOCKER_PROBE_CACHE: join(mkdtempSync(join(tmpdir(), 'cw-dr-')), 'cache.json') } };
};

test('a second call within the TTL is answered from the cache, not a second probe', () => {
  const { env } = scene('exit 0');
  let probes = 0;
  const probe = () => { probes++; return false; };
  assert.equal(dockerReachable({ env, now: 1_000, probe }), false);
  assert.equal(dockerReachable({ env, now: 30_000, probe }), false);
  assert.equal(probes, 1);
  assert.equal(dockerReachable({ env, now: 70_000, probe }), false, 'past the TTL');
  assert.equal(probes, 2);
});

test('a different docker binary is never answered from another binary\'s result', () => {
  const a = scene('exit 0');
  const b = { ...a.env, PATH: fakeDocker('exit 1') };
  assert.equal(dockerReachable({ env: a.env, now: 1_000, probe: () => true }), true);
  let probed = false;
  assert.equal(dockerReachable({ env: b, now: 2_000, probe: () => { probed = true; return false; } }), false);
  assert.equal(probed, true);
});

test('a malformed cache or a record from the future means probe again', () => {
  const { env } = scene('exit 0');
  writeFileSync(env.CW_DOCKER_PROBE_CACHE, '{ not json');
  let probes = 0;
  assert.equal(dockerReachable({ env, now: 1_000, probe: () => { probes++; return true; } }), true);
  assert.equal(dockerReachable({ env, now: 500, probe: () => { probes++; return true; } }), true);
  assert.equal(probes, 2);
});

test('no docker on PATH is unreachable without probing', () => {
  const env = { PATH: mkdtempSync(join(tmpdir(), 'cw-nodocker-')), CW_DOCKER_PROBE_CACHE: join(tmpdir(), `cw-dr-none-${process.pid}.json`) };
  assert.equal(resolveDocker(env), null);
  assert.equal(dockerReachable({ env, probe: () => { throw new Error('must not probe'); } }), false);
});

test('on Windows Docker Desktop\'s sh script named docker is passed over for docker.exe', { skip: !WIN && 'win32 resolution' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-fake-docker-'));
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\n');
  assert.equal(resolveDocker({ PATH: dir }), null, 'the sh script alone is no docker');
  writeFileSync(join(dir, 'docker.exe'), '');
  assert.equal(resolveDocker({ PATH: dir }), join(dir, 'docker.exe'));
});

test('against a daemon that never answers, the first process pays the bound and the next pays nothing', () => {
  const hang = WIN ? hangingDocker() : null;
  const { bin, env } = WIN ? { bin: hang.dir, env: { ...hang.env, CW_DOCKER_PROBE_CACHE: join(mkdtempSync(join(tmpdir(), 'cw-dr-')), 'cache.json') } } : scene('sleep 30');
  const lib = new URL('../docker-reachable.mjs', import.meta.url).href;
  const run = () => {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(lib)}).then((m) => process.stdout.write(String(m.dockerReachable())))`],
      { encoding: 'utf8', env: { ...process.env, ...env, CW_DOCKER_PROBE_RETRY_MS: '1000', PATH: `${bin}${delimiter}${process.env.PATH}` }, timeout: 40_000 });
    return { out: r.stdout, ms: Date.now() - t0 };
  };
  const first = run();
  const second = run();
  assert.equal(first.out, 'false');
  assert.ok(first.ms >= 9_000, `first probe returned in ${first.ms}ms, so it did not wait for the bound`);
  assert.equal(second.out, 'false');
  assert.ok(second.ms < 5_000, `second process took ${second.ms}ms; the cached answer was not used`);
});

test('probeWithRetry asks again only after a timeout, with the longer bound', async () => {
  const { probeWithRetry } = await import('../docker-reachable.mjs');
  const seen = [];
  const seq = (...results) => (timeout) => { seen.push(timeout); return results.shift(); };
  assert.equal(probeWithRetry(seq({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }, { status: 0 }), { first: 10, retry: 45 }), true);
  assert.deepEqual(seen, [10, 45]);
  seen.length = 0;
  assert.equal(probeWithRetry(seq({ status: 1 }), { first: 10, retry: 45 }), false, 'a refusing daemon is down, not retried');
  assert.deepEqual(seen, [10]);
  seen.length = 0;
  assert.equal(probeWithRetry(seq({ status: null, error: { code: 'ETIMEDOUT' } }, { status: null, error: { code: 'ETIMEDOUT' } }), { first: 10, retry: 45 }), false, 'two timeouts are down');
  assert.equal(probeWithRetry(seq({ status: 0 })), true);
});
