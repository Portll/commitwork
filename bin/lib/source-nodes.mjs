// bin/lib/source-nodes.mjs — the parse stage of the action pipeline (bin/lib/action-pipeline.mjs): for one
// source file, its language, its nodes (functions, methods, classes), the names each node calls, the
// routes and entry points it declares, and the commitwork-exclude markers in its comments.
//
// EVERYTHING IS READ OFF A MASK. JavaScript and TypeScript are classified by flow/lexer.mjs, every other
// language by lexGeneric below; either way the interior of every comment and string is replaced by
// filler of the same length (newlines kept), so `// function ghost() {` mints no node, a `}` inside a
// string closes nothing, and offsets still index the original file.
//
// HAND-ROLLED AND ASSUMED UNSOUND. Node boundaries are found from braces (or indentation for Python and
// Ruby) and a header shape, not by a compiler. Every record says which: provenance 'lexed' (a mask and a
// balanced structure), 'file-only' (a language this has no node grammar for: the file is one node) or
// 'void' (the lexer reached a state it cannot account for). A void file is UNKNOWN, never clean: its
// results still attach to its file node, and its exclusion markers are not honoured, because a marker
// read off a mask that may be wrong could exclude code nobody marked.
//
// fact: an exclusion marker counts only inside a comment / a string that happens to contain the marker text must not exclude the code around it (expiry: never, prev: not built)
// fact: a marker with no reason is refused, not honoured / an exclusion is a coverage cost, and a cost with no stated reason has not been reviewed (expiry: never, prev: not built)
import { classify } from '../../flow/lexer.mjs';
import { maskFrom } from '../../flow/verify.mjs';
import { braceIndex } from '../../codegraph/lexical.mjs';

// Bump when any output below changes shape or meaning: it is part of every parse-cache key.
export const PARSER_VERSION = 1;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_CALLS_PER_NODE = 256;
const MAX_HEADER = 400;

const EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  java: 'java', kt: 'kotlin', kts: 'kotlin', scala: 'scala', groovy: 'groovy', gradle: 'groovy',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', m: 'objc', mm: 'objc',
  cs: 'csharp', go: 'go', rs: 'rust', swift: 'swift', php: 'php', dart: 'dart', sol: 'solidity',
  py: 'python', pyw: 'python', rb: 'ruby', rake: 'ruby',
  sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell', ps1: 'powershell', pl: 'perl', pm: 'perl',
  r: 'r', ex: 'elixir', exs: 'elixir', yml: 'yaml', yaml: 'yaml', toml: 'toml',
  sql: 'sql', lua: 'lua', hs: 'haskell', cob: 'cobol', cbl: 'cobol', cpy: 'cobol',
  html: 'html', htm: 'html', xml: 'xml', vue: 'vue', svelte: 'svelte', css: 'css', scss: 'css',
  tf: 'hcl', hcl: 'hcl',
};
const NAMED = { Dockerfile: 'dockerfile', Containerfile: 'dockerfile', Makefile: 'make', GNUmakefile: 'make', Gemfile: 'ruby', Rakefile: 'ruby', Jenkinsfile: 'groovy' };
const SHEBANG = [[/\b(node|deno|bun)\b/, 'javascript'], [/\bpython[0-9.]*\b/, 'python'], [/\bruby\b/, 'ruby'], [/\bperl\b/, 'perl'], [/\b(bash|sh|zsh|ksh|dash)\b/, 'shell']];

// How each language is lexed and which node grammar it gets. js: flow/lexer.mjs. Others: lexGeneric.
const C_LIKE = { line: ['//'], block: [['/*', '*/']], quotes: ['"', "'"], nodes: 'brace' };
const HASH = { line: ['#'], block: [], quotes: ['"', "'"], hashAtWord: true, noEscapeSingle: true, nodes: null };
export const GRAMMAR = {
  javascript: { lexer: 'js', nodes: 'brace' }, typescript: { lexer: 'js', nodes: 'brace' },
  java: C_LIKE, groovy: { ...C_LIKE, triple: ["'''", '"""'] }, c: C_LIKE, cpp: C_LIKE, objc: C_LIKE, csharp: C_LIKE,
  dart: { ...C_LIKE, triple: ["'''", '"""'] }, solidity: C_LIKE,
  kotlin: { ...C_LIKE, quotes: ['"'], charQuote: true, triple: ['"""'], nestBlock: true },
  scala: { ...C_LIKE, quotes: ['"'], charQuote: true, triple: ['"""'], nestBlock: true },
  swift: { ...C_LIKE, quotes: ['"'], triple: ['"""'], nestBlock: true },
  go: { ...C_LIKE, quotes: ['"'], charQuote: true, raw: ['`'] },
  rust: { ...C_LIKE, quotes: ['"'], charQuote: true, nestBlock: true },
  php: { ...C_LIKE, line: ['//', '#'], hashAtWord: true, hashNotBefore: '[' },
  css: { line: [], block: [['/*', '*/']], quotes: ['"', "'"], nodes: null },
  python: { line: ['#'], block: [], quotes: ['"', "'"], triple: ['"""', "'''"], hashAtWord: true, nodes: 'indent' },
  ruby: { ...HASH, block: [['=begin', '=end']], noEscapeSingle: false, nodes: 'ruby' },
  shell: HASH, perl: HASH, r: HASH, elixir: { ...HASH, triple: ['"""'] }, yaml: HASH, toml: HASH, dockerfile: HASH, make: HASH, hcl: { ...HASH, line: ['#', '//'], block: [['/*', '*/']] },
  powershell: { ...HASH, block: [['<#', '#>']] },
  sql: { line: ['--'], block: [['/*', '*/']], quotes: ["'"], nodes: null },
  lua: { line: ['--'], block: [['--[[', ']]']], quotes: ['"', "'"], nodes: null },
  haskell: { line: ['--'], block: [['{-', '-}']], quotes: ['"'], nestBlock: true, nodes: null },
  html: { line: [], block: [['<!--', '-->']], quotes: [], nodes: null }, xml: { line: [], block: [['<!--', '-->']], quotes: [], nodes: null },
  vue: { line: [], block: [['<!--', '-->']], quotes: [], nodes: null }, svelte: { line: [], block: [['<!--', '-->']], quotes: [], nodes: null },
};

/** The language of a repo-relative path, from its name, then its extension, then its shebang line. null: not source this knows. */
export function detectLanguage(path, head = '') {
  const base = String(path).slice(String(path).lastIndexOf('/') + 1);
  if (NAMED[base]) return NAMED[base];
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    const lang = EXT[base.slice(dot + 1).toLowerCase()];
    if (lang) return lang;
  }
  if (head.startsWith('#!')) {
    const line = head.slice(0, head.indexOf('\n') >>> 0);
    for (const [re, lang] of SHEBANG) if (re.test(line)) return lang;
  }
  return null;
}

/** Whether a name alone (no content) could be source: the walk reads only these. */
export const maybeSource = (path) => {
  const base = String(path).slice(String(path).lastIndexOf('/') + 1);
  if (NAMED[base]) return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? !!EXT[base.slice(dot + 1).toLowerCase()] : true; // extensionless: may carry a shebang
};

// ── lexing ──────────────────────────────────────────────────────────────────

const startsAt = (s, i, tok) => s.startsWith(tok, i);

/**
 * -> { ok, reason, masked, comments: [{ start, end, text }] }. Masks comment and string interiors.
 * ok:false is an unterminated string or block comment: the file is void.
 */
export function lexGeneric(src, g) {
  const s = String(src);
  const n = s.length;
  const out = s.split('');
  const comments = [];
  const fill = (a, b) => { for (let k = a; k < b; k += 1) if (out[k] !== '\n') out[k] = 'x'; };
  const triples = g.triple || [];
  let i = 0;
  while (i < n) {
    const c = s[i];
    const block = (g.block || []).find(([open]) => startsAt(s, i, open));
    if (block) {
      const [open, close] = block;
      let depth = 1;
      let j = i + open.length;
      while (j < n && depth) {
        if (g.nestBlock && startsAt(s, j, open)) { depth += 1; j += open.length; } else if (startsAt(s, j, close)) { depth -= 1; j += close.length; } else j += 1;
      }
      if (depth) return { ok: false, reason: `block comment opened at ${i} runs past the end`, masked: null, comments: [] };
      comments.push({ start: i, end: j, text: s.slice(i + open.length, j - close.length) });
      fill(i + open.length, j - close.length);
      i = j;
      continue;
    }
    const line = (g.line || []).find((tok) => startsAt(s, i, tok)
      && !(tok === '#' && g.hashAtWord && i > 0 && !/[\s;]/.test(s[i - 1]))
      && !(tok === '#' && g.hashNotBefore && s[i + 1] === g.hashNotBefore));
    if (line) {
      let j = s.indexOf('\n', i);
      if (j < 0) j = n;
      comments.push({ start: i, end: j, text: s.slice(i + line.length, j) });
      fill(i + line.length, j);
      i = j;
      continue;
    }
    const triple = triples.find((t) => startsAt(s, i, t));
    if (triple) {
      const j = s.indexOf(triple, i + 3);
      if (j < 0) return { ok: false, reason: `triple-quoted string opened at ${i} runs past the end`, masked: null, comments: [] };
      fill(i + 3, j);
      i = j + 3;
      continue;
    }
    if ((g.raw || []).includes(c)) {
      const j = s.indexOf(c, i + 1);
      if (j < 0) return { ok: false, reason: `raw string opened at ${i} runs past the end`, masked: null, comments: [] };
      fill(i + 1, j);
      i = j + 1;
      continue;
    }
    // A character literal ('a', '\n', '\u{1F600}') in a language where ' also opens a lifetime or symbol.
    if (c === "'" && g.charQuote) {
      const m = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/.exec(s.slice(i, i + 16));
      if (m) { fill(i + 1, i + m[0].length - 1); i += m[0].length; continue; }
      i += 1;
      continue;
    }
    if ((g.quotes || []).includes(c)) {
      let j = i + 1;
      const escapes = !(c === "'" && g.noEscapeSingle); // a shell-style '…' has no escapes
      while (j < n && s[j] !== c) {
        if (s[j] === '\\' && escapes) j += 1;
        else if (s[j] === '\n' && g.nodes !== null && c !== '`') break; // only shell-like strings span lines
        j += 1;
      }
      if (j >= n || s[j] !== c) return { ok: false, reason: `string opened at ${i} is not closed`, masked: null, comments: [] };
      fill(i + 1, j);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return { ok: true, reason: null, masked: out.join(''), comments };
}

function lexJs(src) {
  const c = classify(src);
  if (!c.ok) return { ok: false, reason: `lexer bailed: ${c.reason}`, masked: null, comments: [] };
  const m = maskFrom(src, c.spans);
  if (!m.ok) return { ok: false, reason: `mask failed: ${m.error}`, masked: null, comments: [] };
  const comments = c.spans.filter((sp) => sp.kind === 'line' || sp.kind === 'block')
    .map((sp) => ({ start: sp.start, end: sp.end, text: src.slice(sp.innerStart, sp.innerEnd) }));
  return { ok: true, reason: null, masked: m.masked, comments };
}

function lineIndex(s) {
  const starts = [0];
  for (let i = 0; i < s.length; i += 1) if (s[i] === '\n') starts.push(i + 1);
  return (off) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
}

// ── nodes ───────────────────────────────────────────────────────────────────

// Words that read as `name(` but name no function: never a node's name and never a call.
const KEYWORDS = new Set(('if else for while switch catch with foreach elif unless until match when return typeof sizeof '
  + 'throw await async yield function fn func def lambda new delete void instanceof in of and or not is').split(' '));
const CONTROL = /^(?:\}\s*)?(?:else\s+if|if|else|for|foreach|while|do|switch|try|catch|finally|with|loop|match|select|synchronized|using|lock|unsafe|when|guard|defer|elif|unless|until|case|default)\b/;
const CLASSY = /\b(class|interface|struct|enum|trait|impl|object|namespace|module|record|extension|protocol|union)\b\s*(?:<[^{]*?>\s*)?([A-Za-z_$][\w$]*)?/;
const IDENT_BEFORE = /(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*$/;

// The name a header declares and its offset in the header, or null. Functions: the identifier before the last
// parenthesised group an identifier names (`func (r *T) Name(a int) (int, error)` -> Name), or the binding an
// arrow or function expression is assigned to. Classes: the name after class/struct/impl ... for X/...
function declared(h) {
  const classy = CLASSY.exec(h);
  if (classy && !/\(/.test(h.slice(0, classy.index))) {
    let name = classy[2] || null;
    if (classy[1] === 'impl') { const f = /\bfor\s+([A-Za-z_$][\w$]*)/.exec(h); if (f) name = f[1]; }
    if (name) return { name, kind: 'class', at: classy.index };
  }
  const assigned = /(?<![\w$])([A-Za-z_$][\w$]*)\s*(?::\s*[\w$.<>[\], ]+)?\s*=\s*(?:async\s+)?(?:function\b[^(]*)?\([^()]*\)\s*(?::[^=]*)?=>?\s*$/.exec(h)
    || /(?<![\w$])([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s+)?function\b/.exec(h);
  if (assigned && !KEYWORDS.has(assigned[1])) return { name: assigned[1], kind: 'function', at: assigned.index };
  const groups = [];
  let depth = 0;
  let open = -1;
  for (let i = 0; i < h.length; i += 1) {
    if (h[i] === '(') { if (depth === 0) open = i; depth += 1; } else if (h[i] === ')' && depth > 0) { depth -= 1; if (depth === 0) groups.push([open, i]); }
  }
  if (!groups.length) return null;
  const tail = h.slice(groups[groups.length - 1][1] + 1);
  // after the parameters: a return type, throws, const, where, an arrow — never another call or an assignment
  if (/[=;]/.test(tail.replace(/=>|->/g, '')) || /\(/.test(tail)) return null;
  // `key: value` in an object literal (`filter: f(x), diff: {`) is a property, not a declaration
  if (/,\s*[A-Za-z_$][\w$]*\s*:(?!:)/.test(tail)) return null;
  for (let g = groups.length - 1; g >= 0; g -= 1) {
    const m = IDENT_BEFORE.exec(h.slice(0, groups[g][0]));
    if (m && !KEYWORDS.has(m[1])) return { name: m[1], kind: 'function', at: m.index };
  }
  return null;
}

// A node starts on the line its name is declared on: annotations, decorators and attributes above it are
// read by the route pass, and comments above it are not part of it.
function braceNodes(masked) {
  const brace = braceIndex(masked);
  if (!brace.ok) return { ok: false, reason: brace.reason, nodes: [] };
  const nodes = [];
  const opens = [...brace.match.keys()].sort((a, b) => a - b);
  for (const p of opens) {
    // Walk back to the statement boundary, stepping over parenthesised text whole, so a default
    // parameter (`opts = {}`) or an object argument is not taken for the end of the previous statement.
    // An unmatched `(` means the brace opens inside an argument list (a callback): that is the boundary.
    let b = p - 1;
    let paren = 0;
    for (; b >= 0 && b > p - 4 * MAX_HEADER; b -= 1) {
      const ch = masked[b];
      if (ch === ')') paren += 1;
      else if (ch === '(') { if (paren === 0) break; paren -= 1; }
      else if (paren === 0 && (ch === ';' || ch === '{' || ch === '}')) break;
    }
    // A declaration header is short; past MAX_HEADER characters the text before the brace is data (a
    // long literal, minified code), and reading all of it for every brace is quadratic.
    let from = Math.max(b + 1, p - MAX_HEADER);
    while (from < p && /\s/.test(masked[from])) from += 1;
    const header = masked.slice(from, p);
    if (!header.trim() || CONTROL.test(header)) continue;
    // Inside an argument list only a named function expression declares anything; an object literal
    // or an anonymous callback there is part of the call, not a node of its own.
    if (b >= 0 && masked[b] === '(' && !/^(?:async\s+)?function\s*\*?\s*[A-Za-z_$]/.test(header)) continue;
    const d = declared(header);
    if (!d) continue;
    const start = masked.lastIndexOf('\n', from + d.at) + 1;
    nodes.push({ name: d.name, kind: d.kind, start: Math.max(start, from), bodyStart: p, end: brace.match.get(p) });
  }
  return { ok: true, reason: null, nodes };
}

// Python and Ruby: a def/class header and the lines indented under it. A line whose first character sits
// inside a string that opened on an earlier line (a docstring) never ends a block.
function indentNodes(src, masked, lang) {
  const lines = masked.split('\n');
  const rawLines = src.split('\n');
  const offsets = [];
  let at = 0;
  for (const l of lines) { offsets.push(at); at += l.length + 1; }
  const indent = (l) => l.length - l.trimStart().length;
  // A comment-only line never ends a block, and neither does one that starts inside a string opened
  // above it (a docstring): the mask turned its leading spaces into filler, so it has no indentation.
  const blank = (k) => {
    const t = lines[k].trim();
    return !t || t.startsWith('#') || (lines[k][0] === 'x' && rawLines[k][0] !== 'x');
  };
  const header = lang === 'python' ? /^(\s*)(?:async\s+def|def|class)\s+([A-Za-z_]\w*)/ : /^(\s*)(?:def|class|module)\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/;
  const nodes = [];
  for (let k = 0; k < lines.length; k += 1) {
    const m = header.exec(lines[k]);
    if (!m) continue;
    const ind = m[1].length;
    let last = k;
    for (let j = k + 1; j < lines.length; j += 1) {
      if (blank(j)) continue;
      if (indent(lines[j]) <= ind) {
        if (lang === 'ruby' && /^\s*end\b/.test(lines[j]) && indent(lines[j]) === ind) last = j;
        break;
      }
      last = j;
    }
    const kind = /\bclass|module\b/.test(lines[k].slice(0, lines[k].indexOf(m[2]))) ? 'class' : 'function';
    nodes.push({ name: m[2], kind, start: offsets[k] + ind, bodyStart: offsets[k] + lines[k].length, end: offsets[last] + lines[last].length });
  }
  return { ok: true, reason: null, nodes };
}

// ── markers ─────────────────────────────────────────────────────────────────

const MARKER = /commitwork-exclude-(start|end|line|next-line)\b(?:\[([^\]\n]*)\])?(?:\s*:\s*([^\n]*))?/g;

/** commitwork-exclude markers in comments, paired into excluded line ranges. Unpaired or reasonless markers are refused. */
export function exclusionBlocks(comments, lineOf) {
  const blocks = [];
  const refused = [];
  let open = null;
  for (const c of comments) {
    for (const m of c.text.matchAll(MARKER)) {
      const atLine = lineOf(c.start) + (c.text.slice(0, m.index).match(/\n/g) || []).length;
      const scope = m[2] ? m[2].split(',').map((x) => x.trim()).filter(Boolean).sort() : [];
      const reason = (m[3] || '').replace(/\s*(?:\*\/|--!?>|#>|-\}|\]\])\s*$/, '').trim();
      const kind = m[1];
      if (kind === 'end') {
        if (!open) { refused.push({ line: atLine, marker: kind, why: 'an end with no open start' }); continue; }
        blocks.push({ ...open, endLine: atLine, endMarkerLine: atLine });
        open = null;
        continue;
      }
      if (!reason) { refused.push({ line: atLine, marker: kind, why: 'no reason given after the colon' }); continue; }
      if (kind === 'start') {
        if (open) { refused.push({ line: atLine, marker: kind, why: `a start inside the block opened at line ${open.startLine}` }); continue; }
        open = { startLine: atLine, scope, reason, marker: 'start', markerLine: atLine };
      } else {
        const target = kind === 'line' ? atLine : atLine + 1;
        blocks.push({ startLine: target, endLine: target, scope, reason, marker: kind, markerLine: atLine });
      }
    }
  }
  if (open) refused.push({ line: open.startLine, marker: 'start', why: 'never closed: it excludes nothing' });
  return { blocks, refused };
}

// ── routes and entry points ─────────────────────────────────────────────────

const ROUTES = [
  [/\b(?:app|router|server|api|fastify|routes|r)\.(get|post|put|patch|delete|all|options|head)\s*\(\s*(['"`])([^'"`\n]+)\2/g, 1, 3],
  [/@[\w.]*\.(route|get|post|put|patch|delete|api_route|websocket)\s*\(\s*(['"])([^'"\n]+)\2/g, 1, 3],
  [/@(Get|Post|Put|Patch|Delete|Request)Mapping\s*(?:\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*"([^"\n]*)")?/g, 1, 2],
  [/\bHandleFunc\s*\(\s*"([^"\n]+)"/g, null, 1],
  [/\.(GET|POST|PUT|PATCH|DELETE|Handle)\s*\(\s*"([^"\n]+)"/g, 1, 2],
  [/#\[(get|post|put|patch|delete)\s*\(\s*"([^"\n]+)"/g, 1, 2],
  [/\.route\s*\(\s*"([^"\n]+)"/g, null, 1],
  [/\bregister_rest_route\s*\(\s*['"][^'"\n]*['"]\s*,\s*['"]([^'"\n]+)['"]/g, null, 1],
  [/\badd_action\s*\(\s*['"](wp_ajax_(?:nopriv_)?[\w-]+)['"]/g, null, 1],
];
const REQUEST_INPUT = /\$_(?:GET|POST|REQUEST|COOKIE|FILES|SERVER)\b|\breq\.(?:body|query|params|headers|cookies)\b|\brequest\.(?:args|form|json|GET|POST|body|query_params)\b|\bprocess\.argv\b|\bsys\.argv\b|\bos\.Args\b|\bstd::env::args\b/g;

function routesOf(src, masked, lineOf) {
  const routes = [];
  for (const [re, mi, pi] of ROUTES) {
    for (const m of src.matchAll(re)) {
      if (masked[m.index] !== src[m.index]) continue; // the match starts inside a comment or a string
      const rest = src.slice(m.index + m[0].length, src.indexOf('\n', m.index + m[0].length) >>> 0);
      const handler = /,\s*([A-Za-z_$][\w$.]*)\s*\)?\s*;?\s*\}?\s*$/.exec(rest);
      routes.push({ method: mi ? String(m[mi]).toUpperCase() : 'ANY', path: m[pi] ?? '', line: lineOf(m.index), handler: handler ? handler[1].split('.').pop() : null });
    }
  }
  // Two patterns can read one declaration (a decorator is also a `.route(` call): one route per line and path.
  const seen = new Map();
  for (const r of routes) {
    const k = `${r.line}|${r.path}`;
    const had = seen.get(k);
    if (!had || (had.method === 'ANY' && r.method !== 'ANY')) seen.set(k, r);
  }
  routes.length = 0;
  routes.push(...seen.values());
  const inputs = [];
  for (const m of masked.matchAll(REQUEST_INPUT)) inputs.push(lineOf(m.index));
  return { routes: routes.sort((a, b) => a.line - b.line || (a.path < b.path ? -1 : 1)), inputLines: [...new Set(inputs)].sort((a, b) => a - b) };
}

// ── one file ────────────────────────────────────────────────────────────────

const CALL = /(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g; // the lookbehind keeps a long identifier-like run from rescanning at every offset

/**
 * -> { lang, provenance: 'lexed'|'file-only'|'void', reason, lines, nodes, routes, inputLines, exclusions: { blocks, refused } }
 * nodes: [{ name, qname, kind, startLine, endLine, depth, calls: [name], callsTruncated }], the file node first.
 */
export function parseSource(path, src) {
  const text = String(src);
  const lang = detectLanguage(path, text.slice(0, 200));
  const lines = text.length ? text.split('\n').length : 0;
  const fileNode = { name: '<file>', qname: '<file>', kind: 'file', startLine: 1, endLine: Math.max(lines, 1), depth: 0, calls: [], callsTruncated: false };
  const base = { lang, lines, routes: [], inputLines: [], exclusions: { blocks: [], refused: [] } };
  const g = lang && GRAMMAR[lang];
  if (!g) return { ...base, provenance: 'file-only', reason: lang ? `no grammar for ${lang}` : 'language not detected', nodes: [fileNode] };
  const lexed = g.lexer === 'js' ? lexJs(text) : lexGeneric(text, g);
  if (!lexed.ok) return { ...base, provenance: 'void', reason: lexed.reason, nodes: [fileNode] };
  const { masked } = lexed;
  const lineOf = lineIndex(text);
  const exclusions = exclusionBlocks(lexed.comments, lineOf);
  const { routes, inputLines } = routesOf(text, masked, lineOf);
  let found = { ok: true, nodes: [] };
  if (g.nodes === 'brace') found = braceNodes(masked);
  else if (g.nodes === 'indent' || g.nodes === 'ruby') found = indentNodes(text, masked, lang);
  if (!found.ok) return { ...base, routes, inputLines, exclusions, provenance: 'void', reason: `structure: ${found.reason}`, nodes: [fileNode] };

  // Nest: each node's parent is the innermost node whose range covers its start.
  const raw = found.nodes.sort((a, b) => a.start - b.start || b.end - a.end);
  const stack = [];
  const nodes = [fileNode];
  for (const nd of raw) {
    while (stack.length && stack[stack.length - 1]._e < nd.start) stack.pop();
    const parent = stack[stack.length - 1];
    const node = { name: nd.name, qname: parent ? `${parent.qname}.${nd.name}` : nd.name, kind: nd.kind,
      startLine: lineOf(nd.start), endLine: lineOf(nd.end), depth: stack.length + 1, calls: [], callsTruncated: false, _s: nd.start, _e: nd.end, _b: nd.bodyStart };
    nodes.push(node);
    stack.push(node);
  }
  // Calls: each call site belongs to the innermost node covering it; a node's own header is not a call.
  // One sweep: call sites come in text order and the nodes nest, so the innermost node covering a call
  // is the top of a stack of the nodes opened so far and not yet closed.
  const inner = nodes.slice(1);
  const sets = new Map(nodes.map((nd) => [nd, new Set()]));
  const open = [];
  let next = 0;
  for (const m of masked.matchAll(CALL)) {
    const name = m[1];
    if (KEYWORDS.has(name)) continue;
    const at = m.index;
    while (next < inner.length && inner[next]._s <= at) {
      while (open.length && open[open.length - 1]._e < inner[next]._s) open.pop();
      open.push(inner[next]);
      next += 1;
    }
    while (open.length && open[open.length - 1]._e < at) open.pop();
    const owner = open.length ? open[open.length - 1] : fileNode;
    if (owner !== fileNode && at < owner._b && owner.name === name) continue; // the node's own header
    sets.get(owner).add(name);
  }
  for (const nd of nodes) {
    const all = [...sets.get(nd)].sort();
    nd.calls = all.slice(0, MAX_CALLS_PER_NODE);
    nd.callsTruncated = all.length > MAX_CALLS_PER_NODE;
    delete nd._s; delete nd._e; delete nd._b;
  }
  return { ...base, routes, inputLines, exclusions, provenance: g.nodes ? 'lexed' : 'file-only', reason: g.nodes ? null : `no node grammar for ${lang}`, nodes };
}
