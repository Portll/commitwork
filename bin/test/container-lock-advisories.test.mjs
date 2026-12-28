// node --test bin/test/container-lock-advisories.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixedRelease, floorsFor, lockedPackages, newer, withFloors } from '../../container/lock-advisories.mjs';
import { parseYaml } from '../actions-gaps.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const vuln = (...fixed) => ({ affected: [{ package: { ecosystem: 'PyPI', name: 'Wc.Match' }, ranges: fixed.map((f) => ({ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: f }] })) }] });

test('every pin in the real lock is read', () => {
  const text = readFileSync(join(ROOT, 'container', 'requirements.txt'), 'utf8');
  const names = lockedPackages(text).map((p) => p.name);
  assert.equal(names.length, text.split('\n').filter((l) => /^[A-Za-z0-9].*==/.test(l)).length);
  assert.ok(names.includes('semgrep') && names.includes('wcmatch'));
});

test('releases compare by number, and a shorter one is padded', () => {
  assert.ok(newer('13.0.0', '12.0.4') && newer('1.10', '1.9'));
  assert.ok(!newer('13.0', '13.0.0') && !newer('1.9', '1.10'));
});

test('the fix is the lowest release past the pinned one', () => {
  assert.equal(fixedRelease(vuln('8.5.2', '14.0', '13.0.0'), 'wc-match', '11.2'), '13.0.0');
  assert.equal(fixedRelease(vuln('8.5.2'), 'wc-match', '11.2'), null);
  assert.equal(fixedRelease(vuln('13.0.0'), 'another', '11.2'), null);
});

test('a package with several advisories gets the floor that clears them all', () => {
  assert.deepEqual(floorsFor([{ name: 'a', fixed: '1.2' }, { name: 'a', fixed: '1.10' }, { name: 'b', fixed: null }]), { a: '1.10' });
});

test('a floor replaces the old one, moves a ceiling it passes, and is added when absent', () => {
  const out = withFloors('# why\nmcp>=1.30.0,<2\nwcmatch>=11.2,<12\nother>=0.66b0\n', { wcmatch: '13.0.0', other: '0.70', idna: '3.21' });
  assert.equal(out, '# why\nmcp>=1.30.0,<2\nwcmatch>=13.0.0,<14\nother>=0.70\nidna>=3.21,<4\n');
});

test('the refresh runs daily, and only the job that never runs the new packages may write', () => {
  const text = readFileSync(join(ROOT, '.github', 'workflows', 'container-lock.yml'), 'utf8');
  const doc = parseYaml(text);
  const get = (n, ...keys) => keys.reduce((m, k) => (m && m.type === 'map' ? m.entries.get(k) : undefined), n);
  assert.deepEqual([...get(doc, 'on').entries.keys()].sort(), ['schedule', 'workflow_dispatch']);
  assert.equal(String(get(doc, 'permissions', 'contents')?.value), 'read');
  assert.equal(get(doc, 'jobs', 'refresh', 'permissions'), undefined);
  assert.equal(String(get(doc, 'jobs', 'land', 'permissions', 'contents')?.value), 'write');
  const landRuns = get(doc, 'jobs', 'land', 'steps').items.map((s) => String(get(s, 'run')?.value || '')).join('\n');
  assert.doesNotMatch(landRuns, /docker|node |npm|pip|relock\.sh/);
  for (const [, ref] of text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) assert.match(ref, /@[0-9a-f]{40}$/);
});
