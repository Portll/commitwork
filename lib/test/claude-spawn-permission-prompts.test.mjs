// lib/claude-spawn.mjs picks the no-prompt flag the installed CLI takes: `--permission-prompts none`
// where `claude --help` lists it, `--permission-mode dontAsk` where it does not, and no unattended
// run at all when the probe cannot tell. Each case runs a fake `claude` that prints a help text.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeArgs, claudeSpawnPlan, permissionPromptsSupport, PROFILES } from '../claude-spawn.mjs';
import { writeNodeFake } from './lib/node-fake.mjs';

const T = mkdtempSync(join(tmpdir(), 'cw-cs-prompts-'));
after(() => rmSync(T, { recursive: true, force: true }));
const env = (extra = {}) => ({ PATH: process.env.PATH, CW_UNATTENDED_POSTURE: 'A', CW_CLAUDE_GUARD_DIR: join(T, 'guard'), ...extra });
const after1 = (a, f) => a[a.indexOf(f) + 1];

const NEW_HELP = '  --permission-mode <mode>   (choices: "acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan")\n  --permission-prompts <who>  Set who answers permission prompts in print mode\n';
const OLD_HELP = '  --permission-mode <mode>   Permission mode to use for the session (choices: "acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan")\n';
let n = 0;
// a fake claude in its own directory that counts its runs and prints `help` (or exits `status`)
function fakeClaude(help, { status = 0 } = {}) {
  const dir = mkdtempSync(join(T, `bin${n++}-`));
  const count = join(dir, 'runs');
  const bin = writeNodeFake(dir, 'claude', `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(count)}, 'x');
process.stdout.write(${JSON.stringify(help)});
process.exit(${status});
`);
  return { bin, runs: () => (existsSync(count) ? readFileSync(count, 'utf8').length : 0) };
}

test('a CLI that lists --permission-prompts gets --permission-prompts none, probed once', () => {
  const { bin, runs } = fakeClaude(NEW_HELP);
  for (const name of ['daily', 'codeql', 'findingAnalysis']) {
    const a = claudeArgs({ ...PROFILES[name], env: env(), bin });
    assert.equal(after1(a, '--permission-prompts'), 'none', name);
    assert.ok(!a.includes('--permission-mode'), name);
  }
  assert.equal(runs(), 1, 'claude --help runs once per process');
});

test('a CLI without --permission-prompts gets --permission-mode dontAsk instead', () => {
  const { bin } = fakeClaude(OLD_HELP);
  for (const name of ['daily', 'codeql', 'cobolworkReviewer', 'divergenceReview']) {
    const a = claudeArgs({ ...PROFILES[name], env: env(), bin });
    assert.ok(!a.includes('--permission-prompts'), `${name}: the old CLI exits on the unknown option`);
    assert.equal(after1(a, '--permission-mode'), 'dontAsk', name);
  }
  // a caller's own mode stays: dontAsk would refuse the edits the issue loop makes
  const loop = claudeArgs({ ...PROFILES.issueLoop, env: env(), bin });
  assert.equal(loop.filter((x) => x === '--permission-mode').length, 1);
  assert.equal(after1(loop, '--permission-mode'), 'acceptEdits');
  assert.ok(!loop.includes('--permission-prompts'));
  // the plan builder probes the bin it will run
  const plan = claudeSpawnPlan(PROFILES.daily, { env: env(), bin });
  try { assert.equal(after1(plan.args, '--permission-mode'), 'dontAsk'); } finally { plan.cleanup(); }
});

test('no caller may ask for dontAsk, auto or bypassPermissions, whichever CLI is installed', () => {
  for (const help of [NEW_HELP, OLD_HELP]) {
    const { bin } = fakeClaude(help);
    for (const mode of ['dontAsk', 'auto', 'bypassPermissions']) {
      assert.throws(() => claudeArgs({ ...PROFILES.daily, permissionMode: mode, env: env(), bin }), /permission mode/, mode);
    }
  }
});

test('a probe that cannot tell refuses the unattended run, and is tried again next time', () => {
  const failing = fakeClaude(NEW_HELP, { status: 1 });
  assert.throws(() => claudeArgs({ ...PROFILES.daily, env: env(), bin: failing.bin }), /refusing an unattended run: .*--help exited 1/);
  assert.throws(() => claudeArgs({ ...PROFILES.daily, env: env(), bin: failing.bin }), /refusing an unattended run/);
  assert.equal(failing.runs(), 2, 'a failed probe is not cached');
  const unreadable = fakeClaude('Usage: claude [options]\n');
  assert.throws(() => claudeArgs({ ...PROFILES.codeql, env: env(), bin: unreadable.bin }), /lists neither --permission-prompts nor --permission-mode dontAsk/);
  assert.throws(() => claudeArgs({ ...PROFILES.daily, env: env(), bin: join(T, 'absent', 'claude') }), /refusing an unattended run: .*did not run/);
  assert.throws(() => claudeSpawnPlan(PROFILES.cobolworkReviewer, { env: env(), bin: failing.bin }), /refusing an unattended run/);
});

test('no probe where no prompt is refused: posture off, an attended session, a named answer', () => {
  const { bin, runs } = fakeClaude(NEW_HELP, { status: 1 });
  assert.ok(!claudeArgs({ ...PROFILES.daily, env: env({ CW_UNATTENDED_POSTURE: 'off' }), bin }).includes('--permission-prompts'));
  assert.ok(!claudeArgs({ ...PROFILES.handoff, env: env(), bin }).includes('--permission-prompts'));
  assert.equal(runs(), 0);
  assert.equal(after1(claudeArgs({ ...PROFILES.daily, env: env({ CW_CLAUDE_PERMISSION_PROMPTS: 'supported' }), bin }), '--permission-prompts'), 'none');
  assert.equal(after1(claudeArgs({ ...PROFILES.daily, env: env({ CW_CLAUDE_PERMISSION_PROMPTS: 'absent' }), bin }), '--permission-mode'), 'dontAsk');
  assert.equal(runs(), 0);
  // any other value is no answer: the probe runs, and this one fails
  assert.throws(() => permissionPromptsSupport({ bin, env: env({ CW_CLAUDE_PERMISSION_PROMPTS: 'bypass' }) }), /refusing an unattended run/);
});
