// lib/docker-reachable.mjs — is the docker daemon answering, asked once per minute rather than per process.
//
// A wedged daemon blocks `docker info` until the probe's 10s bound, and the suite spawns commitwork
// dozens of times, so paying that per process overruns a test run's timeout. The answer is shared
// between processes for a short TTL.
//
// The cache is keyed by the docker binary PATH resolves to and the daemon it would address, so a
// test that puts a fake docker first on PATH is never answered from the real one's result.
// It is a cache, not a record: an unreadable or malformed entry means probe again, never an answer.
// A probe that TIMED OUT is asked once more with a longer bound: under load `docker info` can outrun 10s
// while the daemon is up, and that false "down" voided deps-osv (audit F26). A refusal is not retried.
// env, read at call time: CW_DOCKER_PROBE_CACHE, CW_DOCKER_PROBE_TTL_MS, CW_DOCKER_PROBE_TIMEOUT_MS,
//   CW_DOCKER_PROBE_RETRY_MS, PATH, DOCKER_HOST, DOCKER_CONTEXT

import { readFileSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, delimiter } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { writeAtomic } from '../monitor/lockfile.mjs';

const PROBE_TIMEOUT_MS = 10_000;
const RETRY_TIMEOUT_MS = 45_000;
const ms = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

export function resolveDocker(env = process.env, platform = process.platform) {
  // Docker Desktop ships a sh script named docker beside docker.exe; only the .exe runs on Windows.
  const name = platform === 'win32' ? 'docker.exe' : 'docker';
  const path = platform === 'win32' ? env.PATH ?? env.Path : env.PATH;
  for (const dir of String(path || '').split(delimiter).filter(Boolean)) {
    const p = join(dir, name);
    try { if (existsSync(p) && statSync(p).isFile()) return p; } catch { /* unreadable dir entry is not docker */ }
  }
  return null;
}

const cachePath = (env) => env.CW_DOCKER_PROBE_CACHE || join(tmpdir(), `cw-docker-reachable-${userInfo().uid}.json`);
const ttl = (env) => { const n = Number(env.CW_DOCKER_PROBE_TTL_MS); return Number.isFinite(n) && n >= 0 ? n : 60_000; };

/** run(timeoutMs) -> spawnSync-shaped result; true when it succeeds, retrying once only after a timeout. */
export function probeWithRetry(run, { first = PROBE_TIMEOUT_MS, retry = RETRY_TIMEOUT_MS } = {}) {
  const r = run(first);
  if (r.status === 0) return true;
  const timedOut = (r.error && r.error.code === 'ETIMEDOUT') || !!r.signal;
  return timedOut ? run(retry).status === 0 : false;
}

function defaultProbe(bin, env) {
  return probeWithRetry((timeout) => spawnSync(bin, ['info'], { stdio: 'ignore', timeout, env }),
    { first: ms(env.CW_DOCKER_PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS), retry: ms(env.CW_DOCKER_PROBE_RETRY_MS, RETRY_TIMEOUT_MS) });
}

/** -> true when `docker info` answered successfully within the bound, now or within the TTL. */
export function dockerReachable({ env = process.env, now = Date.now(), probe = defaultProbe } = {}) {
  const bin = resolveDocker(env);
  if (!bin) return false;
  const key = createHash('sha256').update(JSON.stringify([bin, env.DOCKER_HOST || '', env.DOCKER_CONTEXT || ''])).digest('hex').slice(0, 16);
  const path = cachePath(env);
  let entries = {};
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) entries = doc;
  } catch { entries = {}; }
  const hit = entries[key];
  if (hit && typeof hit.up === 'boolean' && Number.isFinite(hit.at) && now - hit.at >= 0 && now - hit.at < ttl(env)) return hit.up;

  const up = probe(bin, env);
  try { writeAtomic(path, JSON.stringify({ ...entries, [key]: { at: now, up } })); } catch { /* a cache that cannot be written costs the next process a probe */ }
  return up;
}
