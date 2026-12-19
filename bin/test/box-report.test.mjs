// bin/test/box-report.test.mjs — the on-box reporter, held to release-report's fixtures, a pinned clock and stubbed feeds.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseArgs, mailDue, fingerprint, redactForClient, cvesOf, MAIL_EVERY_HOURS } from '../box-report.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const FX = join(ROOT, 'fixtures', 'release-evidence');
const fx = (n) => join(FX, `${n}.json`);
const NOW = '2026-10-22T12:00:00Z';
const KEV = readFileSync(fx('kev'), 'utf8');

const KEYS = ['CW_NOW', 'CW_KEV', 'CW_EPSS', 'CW_ADVISORY_INDEX', 'CW_BOX_CACHE', 'CW_MAIL_TRANSPORT', 'CW_MAIL_OUTBOX',
  'CW_MAIL_FROM', 'RESEND_API_KEY', 'CRA_KEV_STALE_DAYS', 'CW_KEV_STALE_DAYS', 'HOME', 'USERPROFILE'];
const saved = {};
let tmp;
let n = 0;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cw-boxrep-'));
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.HOME = process.env.USERPROFILE = join(tmp, 'home');
});
after(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(tmp, { recursive: true, force: true });
});

/** A fresh box each call: its own cache, releases dir with the serving release, outbox and report dir. */
function box(name, { transport = 'none' } = {}) {
  const d = join(tmp, `box${n++}`);
  for (const k of ['CW_KEV', 'CW_EPSS', 'CW_ADVISORY_INDEX']) delete process.env[k];
  process.env.CW_NOW = NOW;
  process.env.CW_BOX_CACHE = join(d, 'cache');
  process.env.CW_MAIL_TRANSPORT = transport;
  process.env.CW_MAIL_OUTBOX = join(d, 'outbox.jsonl');
  process.env.CW_MAIL_FROM = 'Security <alerts@example.com>';
  const doc = JSON.parse(readFileSync(fx(name), 'utf8'));
  const serving = doc.serving || 'f'.repeat(40);
  mkdirSync(join(d, 'releases', serving), { recursive: true });
  return { d, doc, serving, args: (audience = 'dev') => ['--product', doc.product, '--evidence', fx(name), '--releases', join(d, 'releases'),
    '--serving', serving, '--audience', audience, '--to', 'ops@example.com', '--out', join(d, 'reports')] };
}

/** Feeds answer from fixtures; resend answers `mailStatus`. Records every URL asked for. */
function feeds({ kevFails = false, mailStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes('known_exploited')) {
      if (kevFails) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => JSON.parse(KEV) };
    }
    if (u.includes('api.first.org')) return { ok: true, status: 200, json: async () => ({ data: [] }) };
    if (u.includes('api.resend.com')) return { ok: mailStatus < 300, status: mailStatus, text: async () => (mailStatus < 300 ? '{"id":"m1"}' : '{"message":"refused"}') };
    throw new Error(`unexpected fetch ${u}`);
  };
  return { fetchImpl, calls };
}

const run = async (argv, deps) => {
  let out = '';
  let err = '';
  const code = await main(argv, { out: (s) => { out += s; }, err: (s) => { err += s; } }, deps);
  return { code, out, err };
};

describe('arguments', () => {
  test('a complete, well-formed set parses', () => {
    const { errors } = parseArgs(box('clean').args());
    assert.deepEqual(errors, []);
  });
  test('missing, unknown, repeated and malformed values are each refused', () => {
    const errs = (argv) => parseArgs(argv).errors.join('; ');
    assert.match(errs([]), /--product is required/);
    assert.match(errs(['--nope', 'x']), /unknown argument/);
    const a = box('clean').args();
    assert.match(errs([...a, '--to', 'x@example.com']), /--to given twice/);
    assert.match(errs(a.map((v) => (v === 'dev' ? 'everyone' : v))), /--audience must be dev or client/);
    const i = a.indexOf('--serving');
    assert.match(errs([...a.slice(0, i + 1), 'abc123', ...a.slice(i + 2)]), /full 40-character sha/);
    assert.match(errs(a.map((v) => (v === 'ops@example.com' ? 'ops@example.com\nBcc: x@y.z' : v))), /comma-separated addresses/);
  });
  test('bad arguments exit 2 before anything is read or fetched', async () => {
    const f = feeds();
    const r = await run(['--product', 'x'], f);
    assert.equal(r.code, 2);
    assert.deepEqual(f.calls, []);
  });
});

describe('verdicts', () => {
  test('clean evidence: exit 0, both files written, the mail recorded as a dry run and not counted as sent', async () => {
    const b = box('clean');
    const f = feeds();
    const r = await run(b.args(), f);
    assert.equal(r.code, 0, r.err);
    const dir = join(b.d, 'reports', b.doc.product);
    assert.equal(JSON.parse(readFileSync(join(dir, 'dev.json'), 'utf8')).exit.code, 0);
    assert.match(readFileSync(join(dir, 'dev.html'), 'utf8'), /<html/);
    assert.match(r.out, /mail dry-run/);
    assert.equal(existsSync(join(dir, 'dev.mail.json')), false, 'a dry run is never remembered as a sent mail');
    assert.ok(f.calls.some((u) => u.includes('known_exploited')), 'the KEV catalogue was refreshed');
  });
  test('a blocked serving release exits 1', async () => {
    const b = box('serving-blocked');
    assert.equal((await run(b.args(), feeds())).code, 1);
  });
  test('old evidence exits 4', async () => {
    const b = box('stale');
    assert.equal((await run(b.args(), feeds())).code, 4);
  });
  test('invalid evidence exits 2 and writes nothing', async () => {
    const b = box('clean');
    const a = b.args();
    a[a.indexOf('--evidence') + 1] = fx('invalid');
    assert.equal((await run(a, feeds())).code, 2);
    assert.equal(existsSync(join(b.d, 'reports')), false);
  });
  test('a failed KEV refresh with nothing cached is reported, not judged as clean', async () => {
    const b = box('clean');
    const r = await run(b.args(), feeds({ kevFails: true }));
    assert.equal(r.code, 4, 'no catalogue means no second opinion: stale, never ok');
    const rep = JSON.parse(readFileSync(join(b.d, 'reports', b.doc.product, 'dev.json'), 'utf8'));
    assert.ok(rep.warnings.some((w) => /KEV refresh failed \(HTTP 503\); no catalogue is cached/.test(w)), rep.warnings.join('\n'));
  });
  test('a failed KEV refresh keeps the cached catalogue', async () => {
    const b = box('clean');
    mkdirSync(join(b.d, 'cache'), { recursive: true });
    writeFileSync(join(b.d, 'cache', 'kev.json'), KEV);
    const r = await run(b.args(), feeds({ kevFails: true }));
    assert.equal(r.code, 0, r.err);
  });
});

describe('client audience', () => {
  test('names no package, advisory, CVE, host or full sha from the evidence', async () => {
    for (const name of ['serving-blocked', 'disagreement', 'exposure']) {
      const b = box(name);
      await run(b.args('client'), feeds());
      const dir = join(b.d, 'reports', b.doc.product);
      const body = readFileSync(join(dir, 'client.json'), 'utf8') + readFileSync(join(dir, 'client.html'), 'utf8');
      const secrets = new Set();
      for (const r of b.doc.releases) {
        secrets.add(r.sha);
        for (const f of r.verdict ? [...r.verdict.findings, ...r.verdict.blocking] : []) {
          secrets.add(f.id); secrets.add(f.package);
          for (const c of f.cves || []) secrets.add(c);
        }
      }
      for (const v of Object.values(b.doc.source || {})) if (typeof v === 'string' && v.length > 3) secrets.add(v);
      for (const s of secrets) assert.equal(body.includes(s), false, `${name}: client copy carries ${s}`);
      assert.equal(existsSync(join(dir, 'dev.json')), false, 'a client run writes only the client copy');
    }
  });
  test('negative control: the dev copy of the same evidence does carry them', async () => {
    const b = box('serving-blocked');
    await run(b.args('dev'), feeds());
    const body = readFileSync(join(b.d, 'reports', b.doc.product, 'dev.json'), 'utf8');
    const f = b.doc.releases.find((r) => r.sha === b.doc.serving).verdict.blocking[0];
    assert.ok(body.includes(f.package) && body.includes(f.id));
  });
  test('redaction keeps the verdict', () => {
    const rep = { product: 'p', evaluated_at: NOW, evidence: {}, kev: { state: 'fresh' }, serving: null, rollback_eligible: [],
      exposure: { totals: {} }, second_opinion: { performed: true, findings_judged: 0, disagreements: [] }, warnings: ['w'],
      exit: { code: 1, reasons: [`release ${'a'.repeat(40)} is blocked`] } };
    const c = redactForClient(rep);
    assert.equal(c.exit.code, 1);
    assert.equal(c.warnings, 1);
    assert.equal(c.exit.reasons[0].includes('a'.repeat(12)), false);
  });
});

describe('mail', () => {
  test('due on a change, or after MAIL_EVERY_HOURS, and not otherwise', () => {
    const at = (h) => new Date(Date.parse(NOW) + h * 3600_000).toISOString();
    assert.equal(mailDue(null, 'a', NOW), true);
    assert.equal(mailDue({ fingerprint: 'a', sent_at: NOW }, 'b', at(1)), true);
    assert.equal(mailDue({ fingerprint: 'a', sent_at: NOW }, 'a', at(1)), false);
    assert.equal(mailDue({ fingerprint: 'a', sent_at: NOW }, 'a', at(MAIL_EVERY_HOURS)), true);
  });
  test('the fingerprint ignores evidence age but not a new blocking finding', () => {
    const base = { exit: { code: 0, reasons: [] }, serving: { sha: 'a'.repeat(40), blocking: [] }, evidence: { age_hours: 1 } };
    assert.equal(fingerprint(base), fingerprint({ ...base, evidence: { age_hours: 9 } }));
    assert.notEqual(fingerprint(base), fingerprint({ ...base, serving: { ...base.serving, blocking: [{ id: 'G', package: 'p', version: '1' }] } }));
  });
  test('resend: a sent report is remembered and the unchanged rerun is not mailed again', async () => {
    const b = box('serving-blocked', { transport: 'resend' });
    process.env.RESEND_API_KEY = 're_test_key_123456';
    try {
      const f = feeds();
      const first = await run(b.args(), f);
      assert.equal(first.code, 1, first.err);
      assert.match(first.out, /mail sent/);
      const second = await run(b.args(), f);
      assert.match(second.out, /not mailed/);
      assert.equal(f.calls.filter((u) => u.includes('api.resend.com')).length, 1);
    } finally { delete process.env.RESEND_API_KEY; }
  });
  test('resend: a refused send exits 5 and is not remembered, so the next run tries again', async () => {
    const b = box('clean', { transport: 'resend' });
    process.env.RESEND_API_KEY = 're_test_key_123456';
    try {
      const r = await run(b.args(), feeds({ mailStatus: 400 }));
      assert.equal(r.code, 5);
      assert.match(r.err, /not mailed/);
      assert.equal(existsSync(join(b.d, 'reports', b.doc.product, 'dev.mail.json')), false);
    } finally { delete process.env.RESEND_API_KEY; }
  });
});

test('cvesOf collects every well-formed CVE once, sorted', () => {
  const doc = { releases: [{ verdict: { findings: [{ cves: ['CVE-2026-0002', 'bogus'] }], blocking: [{ cves: ['CVE-2026-0001', 'CVE-2026-0002'] }] } }, { verdict: null }] };
  assert.deepEqual(cvesOf(doc), ['CVE-2026-0001', 'CVE-2026-0002']);
});
