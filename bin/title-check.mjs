#!/usr/bin/env node
// title-check — hold an issue or pull-request title to the repository's commit subject rules.
//
// A title is a subject with no body, checked by the same validateConventional the commit-msg hook
// runs. No diff exists, so a closed scope set checks the scope name only, never its paths.
//
// usage: node bin/title-check.mjs [--rules <set>] [--any-scope] [--] <title>
// usage: node bin/title-check.mjs [--rules <set>] [--any-scope] --github-event [<event.json>]
//   --rules <set>    a RULE_SETS name; default `git config commitwork.rules` here, then commitwork
//   --any-scope      take any scope name (a repository with no rule set of its own)
//   --github-event   read .pull_request.title, else .issue.title, from the file or GITHUB_EVENT_PATH
// exit: 0 the title passes · 20 refused · 21 no title could be read from the event · 22 usage
// env, read at call time: GITHUB_EVENT_PATH (the event payload --github-event reads by default)

import { readFileSync } from 'node:fs';
import { isMainModule } from '../lib/is-main.mjs';
import { validateConventional, formatErrors, rulesFor, SUBJECT_MAX } from './lib/conventional-commit.mjs';
import { gitConfig } from './commit-msg.mjs';

export const EXIT = { OK: 0, REFUSED: 20, NO_TITLE: 21, USAGE: 22 };

const shape = (opts) => `  Shape: <type>(<scope>)[!]: <${opts.moodForm === 'active' ? 'verb' : 'imperative verb'}> … (≤${opts.subjectMax ?? SUBJECT_MAX} chars), one line, no body.`;

/** { ok } or { ok: false, lines } for one title under the named rule set. */
export function checkTitle(title, rulesName, { anyScope = false } = {}) {
  const text = String(title ?? '').trim();
  const rules = rulesFor(rulesName);
  if (!rules.ok) return { ok: false, lines: [`title-check: REFUSED. ${rules.why}.`] };
  if (/[\r\n]/.test(text)) {
    return { ok: false, lines: ['title-check: REFUSED. A title is one line; it has a line break.', shape(rules.opts)] };
  }
  // fact: git writes Merge/Revert subjects itself; a person writes every title, so neither is exempt
  const opts = { ...rules.opts, allowMerge: false, ...(anyScope ? { allowedScopes: null } : {}) };
  const verdict = validateConventional(text, opts);
  if (verdict.ok) return { ok: true };
  return {
    ok: false,
    lines: [
      `title-check: REFUSED. The title does not meet the ${rules.name} commit subject rules${anyScope ? ' (any scope)' : ''}.`,
      formatErrors(verdict, { subject: text }),
      shape(rules.opts),
    ],
  };
}

/** The title a GitHub issue or pull-request event carries, or null. */
export function titleFromEvent(payload) {
  const t = payload?.pull_request?.title ?? payload?.issue?.title;
  return typeof t === 'string' ? t : null;
}

export function parseArgs(argv) {
  const out = { rules: null, anyScope: false, event: false, eventPath: null, title: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (a === '--rules') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) return { error: '--rules needs a rule set name' };
      out.rules = argv[++i];
    } else if (a === '--any-scope') out.anyScope = true;
    else if (a === '--github-event') out.event = true;
    else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else positional.push(a);
  }
  if (out.event) {
    if (positional.length > 1) return { error: '--github-event takes at most one event file' };
    out.eventPath = positional[0] ?? null;
  } else {
    if (positional.length !== 1) return { error: 'give exactly one title (quote it)' };
    out.title = positional[0];
  }
  return out;
}

export function main(argv, env = process.env) {
  const args = parseArgs(argv);
  if (args.error) {
    console.error(`title-check: ${args.error}`);
    console.error('  usage: node bin/title-check.mjs [--rules <set>] [--any-scope] [--] <title> | --github-event [<event.json>]');
    return EXIT.USAGE;
  }
  let title = args.title;
  if (args.event) {
    const file = args.eventPath || env.GITHUB_EVENT_PATH;
    if (!file) {
      console.error('title-check: --github-event has no event file, and GITHUB_EVENT_PATH is unset.');
      return EXIT.NO_TITLE;
    }
    let payload;
    try { payload = JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
      console.error(`title-check: the event ${file} could not be read (${e.code || e.message}).`);
      return EXIT.NO_TITLE;
    }
    title = titleFromEvent(payload);
    if (title === null) {
      console.error(`title-check: the event ${file} carries no .pull_request.title or .issue.title.`);
      return EXIT.NO_TITLE;
    }
  }
  const result = checkTitle(title, args.rules ?? gitConfig('commitwork.rules'), { anyScope: args.anyScope });
  if (result.ok) return EXIT.OK;
  for (const line of result.lines) console.error(line);
  return EXIT.REFUSED;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
