// docs.mjs - collects open Markdown tasks ("- [ ] ...") from plans/ (the group
// "plans": harness and cross-product work) and dev/<product>/docs/ (one group per
// product) and renders them as one self-contained HTML board for the /docs command.
// A task in progress carries a note line right beneath it: "  - 途中: <text>".
//
//   node .claude/scripts/docs.mjs build [<product>|plans] [--root <dir>] [--out <file>]
//   node .claude/scripts/docs.mjs list  [<product>|plans] [--root <dir>] [--json]
//   node .claude/scripts/docs.mjs clean [--root <dir>]
//
// build/clean use <cwd>/tmp/docs/ (the session's folder), or <root>/tmp/docs/ with --root.
//
// Node built-ins only. Importing this module has no side effects; the CLI runs
// only when the file is executed directly.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** The browser pane refuses local files somewhere between 449 KB and 600 KB. */
export const MAX_BOARD_BYTES = 440000;
export const DETAIL_MAX_CHARS = 600;
export const TITLE_CUTS = [160, 80];

export const SCOPES = [
  { value: 'research', label: '調査のみ（コードは変えない）' },
  { value: 'plan', label: '計画まで（docs に計画を書く）' },
  { value: 'pr', label: '実装して PR・CI 合格まで' },
  { value: 'merge', label: 'マージまで（auto-merge がオンのときだけ。オフなら PR で止まる）' },
];
export const DEFAULT_SCOPE = 'pr';

/** An error whose message is meant to be shown as "ERROR: <message>" (exit 1). */
export class DocsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DocsError';
  }
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

/** Cuts to at most `max` UTF-16 units without splitting a surrogate pair. */
function cut(str, max) {
  if (str.length <= max) return str;
  let end = max;
  const last = str.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

/** Orders strings by Unicode code point (not by UTF-16 unit, not by locale). */
export function compareCodePoints(a, b) {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1;
    const diff = x.value.codePointAt(0) - y.value.codePointAt(0);
    if (diff !== 0) return diff;
  }
}

function indentWidth(whitespace) {
  let width = 0;
  for (const ch of whitespace) width += ch === '\t' ? 4 : 1;
  return width;
}

/** Removes up to `width` columns of leading indentation (a tab counts as 4). */
function stripIndent(line, width) {
  let col = 0;
  let i = 0;
  while (i < line.length && col < width) {
    if (line[i] === ' ') col += 1;
    else if (line[i] === '\t') col += 4;
    else break;
    i += 1;
  }
  return line.slice(i);
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

// Every pattern runs on a single line (the text is split on CR / LF first). The "s"
// flag lets "." also match U+2028 / U+2029, which Markdown treats as ordinary characters.
const TASK_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\][ \t]+(.*)$/s;
const LIST_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
// The in-progress note under a task: optional bullet, then "途中:" or the full-width colon.
const PROGRESS_RE = /^[ \t]*(?:[-*]\s+)?途中[:：][ \t]*(.*)$/s;
export const PROGRESS_MAX_CHARS = 300;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/s;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/s;
// The special characters are built from their code points so that no editor or
// tool can silently swap them for look-alikes (or for raw line separators).
const EM_DASH = String.fromCharCode(0x2014);
const MIDDLE_DOT = String.fromCharCode(0x00b7);
const UNSAFE_IN_SCRIPT = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
// "<title> EM_DASH <files> DOT <S|M|L> DOT <YYYY-MM-DD>[ DOT <extra>]", each mark with a
// space on both sides; the title is greedy so the last em dash before the size separates.
const META_RE = new RegExp(
  `^(.*) ${EM_DASH} (.*?) ${MIDDLE_DOT} ([SML]) ${MIDDLE_DOT} (\\d{4}-\\d{2}-\\d{2})(?: ${MIDDLE_DOT} (.*))?$`,
  's',
);

function splitMeta(text) {
  const m = META_RE.exec(text);
  if (!m) return { title: text, files: '', size: '', date: '', extra: '' };
  return { title: m[1], files: m[2], size: m[3], date: m[4], extra: m[5] ?? '' };
}

/**
 * Classifies every line once: fenced code, heading, task, other list item,
 * blank or plain text. Tasks remember the heading breadcrumb at their line.
 */
function classifyLines(lines) {
  const info = [];
  const crumbs = [];
  let fence = null;
  for (const raw of lines) {
    const indent = indentWidth(/^[ \t]*/.exec(raw)[0]);
    const blank = raw.trim() === '';
    const fm = FENCE_RE.exec(raw);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && fm[2].trim() === '') fence = null;
      info.push({ kind: 'code', indent, blank });
      continue;
    }
    // A backtick fence may not have a backtick in its info string (that is inline code).
    if (fm && !(fm[1][0] === '`' && fm[2].includes('`'))) {
      fence = { ch: fm[1][0], len: fm[1].length };
      info.push({ kind: 'code', indent, blank: false });
      continue;
    }
    const hm = HEADING_RE.exec(raw);
    if (hm) {
      const level = hm[1].length;
      const text = (hm[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
      while (crumbs.length > 0 && crumbs[crumbs.length - 1].level >= level) crumbs.pop();
      if (text !== '') crumbs.push({ level, text });
      info.push({ kind: 'heading', indent, blank: false });
      continue;
    }
    const tm = TASK_RE.exec(raw);
    if (tm && tm[3].trim() !== '') {
      info.push({
        kind: 'task',
        indent,
        blank: false,
        done: tm[2] !== ' ',
        text: tm[3].trim(),
        headings: crumbs.map((c) => c.text),
      });
      continue;
    }
    info.push({ kind: blank ? 'blank' : LIST_RE.test(raw) ? 'list' : 'text', indent, blank });
  }
  return info;
}

/**
 * The lines below a task that are indented deeper than its bullet and are not
 * task lines themselves. Stops at a heading, at any line indented the same or
 * less, or at a blank line that is not followed by a deeper-indented line.
 */
function captureDetail(lines, info, index, skipLine = -1) {
  const own = info[index].indent;
  const picked = [];
  for (let j = index + 1; j < info.length; j++) {
    const cur = info[j];
    if (cur.kind === 'heading') break;
    if (cur.blank) {
      let k = j + 1;
      while (k < info.length && info[k].blank) k += 1;
      if (k >= info.length || info[k].kind === 'heading' || info[k].indent <= own) break;
      picked.push(-1);
      continue;
    }
    if (cur.indent <= own) break;
    if (cur.kind === 'task' || j === skipLine) continue;
    picked.push(j);
  }
  let common = Infinity;
  for (const j of picked) if (j >= 0 && info[j].indent < common) common = info[j].indent;
  const text = picked
    .map((j) => (j < 0 ? '' : stripIndent(lines[j], common).trimEnd()))
    .join('\n')
    .trim();
  return cut(text, DETAIL_MAX_CHARS);
}

/**
 * Finds the 途中 note directly beneath the task at `index`: among the lines that
 * follow it, up to the first blank line or the first line not indented deeper than
 * the task. A nested task line or a fenced line ends the search too (a note below
 * a child task belongs to the child). Returns { line, text } or null.
 */
function findProgress(lines, info, index) {
  const own = info[index].indent;
  for (let j = index + 1; j < info.length; j++) {
    const cur = info[j];
    if (cur.blank || cur.indent <= own) return null;
    if (cur.kind === 'task' || cur.kind === 'code' || cur.kind === 'heading') return null;
    const m = PROGRESS_RE.exec(lines[j]);
    if (m && m[1].trim() !== '') return { line: j, text: cut(m[1].trim(), PROGRESS_MAX_CHARS) };
  }
  return null;
}

/**
 * Parses one Markdown document.
 * Returns { tasks, open, done }; `tasks` holds the open tasks only:
 * { text, line, depth, headings, progress, detail, title, files, size, date, extra }.
 */
export function parseTasks(markdownText) {
  let text = String(markdownText ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = text.split(/\r\n|\r|\n/);
  const info = classifyLines(lines);
  const tasks = [];
  let done = 0;
  for (let i = 0; i < info.length; i++) {
    const cur = info[i];
    if (cur.kind !== 'task') continue;
    if (cur.done) {
      done += 1;
      continue;
    }
    const note = findProgress(lines, info, i);
    tasks.push({
      text: cur.text,
      line: i + 1,
      depth: cur.indent,
      headings: cur.headings,
      progress: note ? note.text : '',
      detail: captureDetail(lines, info, i, note ? note.line : -1),
      ...splitMeta(cur.text),
    });
  }
  return { tasks, open: tasks.length, done };
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['_archive', 'node_modules']);
/** The name of the group made of plans/ (harness and cross-product work). */
export const PLANS_GROUP = 'plans';
/** Directly under plans/, plan-mode drafts are not work items. */
const PLANS_SKIP_TOP = new Set(['_inbox']);

/** True for a real directory; false for files, symlinks, junctions, missing paths. */
function isRealDir(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Directories directly under <root>/dev/ whose "docs" folder is its own local docs repo (has its own .git). */
export function listProducts(root) {
  const dev = path.join(path.resolve(root), 'dev');
  if (!isRealDir(dev)) return [];
  return fs
    .readdirSync(dev)
    .filter((name) => isRealDir(path.join(dev, name)) && isRealDir(path.join(dev, name, 'docs')) && fs.existsSync(path.join(dev, name, 'docs', '.git')))
    .sort(compareCodePoints);
}

function checkProductName(product) {
  const bad =
    typeof product !== 'string' ||
    product === '' ||
    product === '.' ||
    product.includes('/') ||
    product.includes('\\') ||
    product.includes('..');
  if (bad) {
    throw new DocsError(
      `製品名が正しくありません: "${String(product)}"（dev/ の直下にあるフォルダ名を 1 つだけ指定してください）`,
    );
  }
}

function walkMarkdown(dir, rel, out, skipTop = null) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    const childRel = rel === '' ? name : `${rel}/${name}`;
    if (st.isDirectory()) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      if (rel === '' && skipTop && skipTop.has(name)) continue;
      walkMarkdown(full, childRel, out, skipTop);
    } else if (st.isFile() && name.toLowerCase().endsWith('.md')) {
      out.push(childRel);
    }
  }
}

function readFiles(dir, pathPrefix, skipTop) {
  const rels = [];
  walkMarkdown(dir, '', rels, skipTop);
  rels.sort(compareCodePoints);
  return rels.map((rel) => {
    const parsed = parseTasks(fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8'));
    return {
      path: `${pathPrefix}${rel}`,
      rel,
      open: parsed.open,
      done: parsed.done,
      tasks: parsed.tasks,
    };
  });
}

/**
 * Reads every *.md under plans/ (group "plans", first) and under
 * dev/<product>/docs/. With `product` set, only that product is read;
 * "plans" selects the plans group. Returns [{ name, files: [{ path, rel, open,
 * done, tasks }] }], products and files ordered by code point. Files without
 * tasks are included.
 */
export function scan(root, product) {
  const base = path.resolve(root);
  const plansDir = path.join(base, 'plans');
  const plansGroup = () => ({ name: PLANS_GROUP, files: readFiles(plansDir, 'plans/', PLANS_SKIP_TOP) });
  let names;
  const groups = [];
  if (product === undefined || product === null) {
    names = listProducts(base);
    if (isRealDir(plansDir)) groups.push(plansGroup());
  } else {
    checkProductName(product);
    if (product === PLANS_GROUP) return isRealDir(plansDir) ? [plansGroup()] : [];
    const known = listProducts(base);
    if (!known.includes(product)) {
      const hint = known.length > 0 ? ` いまある製品: ${known.join(', ')}` : '';
      throw new DocsError(`製品 "${product}" が見つかりません（dev/${product}/docs がありません）。${hint}`.trim());
    }
    names = [product];
  }
  for (const name of names) {
    groups.push({ name, files: readFiles(path.join(base, 'dev', name, 'docs'), `dev/${name}/docs/`, null) });
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

function taskHash(product, rel, text) {
  return createHash('sha1').update(`${product}\n${rel}\n${text}`, 'utf8').digest('hex').slice(0, 8);
}

/**
 * Turns the result of scan() into the model that is embedded in the page and
 * printed by `list --json`. Options: { root, generatedAt }.
 */
export function buildModel(scanned, options = {}) {
  const generatedAt =
    options.generatedAt instanceof Date
      ? options.generatedAt.toISOString()
      : (options.generatedAt ?? new Date().toISOString());
  const root = options.root === undefined ? '' : toPosix(path.resolve(options.root));
  const seen = new Map();
  const products = [];
  let open = 0;
  let done = 0;
  let files = 0;
  for (const product of scanned) {
    const boardFiles = [];
    for (const file of product.files) {
      done += file.done;
      if (file.tasks.length === 0) continue;
      const tasks = file.tasks.map((task) => {
        const hash = taskHash(product.name, file.rel ?? file.path, task.text);
        const count = (seen.get(hash) ?? 0) + 1;
        seen.set(hash, count);
        return {
          id: count === 1 ? hash : `${hash}-${count}`,
          line: task.line,
          depth: task.depth,
          headings: [...task.headings],
          title: task.title,
          files: task.files,
          size: task.size,
          date: task.date,
          extra: task.extra,
          progress: task.progress ?? '',
          detail: task.detail,
        };
      });
      boardFiles.push({ path: file.path, open: tasks.length, done: file.done, tasks });
      open += tasks.length;
      files += 1;
    }
    if (boardFiles.length > 0) products.push({ name: product.name, files: boardFiles });
  }
  return {
    generatedAt,
    root,
    products,
    totals: { open, done, files, products: products.length },
    truncated: { details: false, titles: false },
  };
}

// ---------------------------------------------------------------------------
// The copied text
// ---------------------------------------------------------------------------

/**
 * Builds the text the owner pastes back into the chat.
 * This function is also inserted into the page with toString(), so it must not
 * reference anything outside itself.
 * Input: { items: [{ title, path, line, headings, progress, scopeLabel, note }], globalNote, generatedAt }.
 */
export function formatSelection(input) {
  var items = (input && input.items) || [];
  if (items.length === 0) return '';
  var oneLine = function (value) {
    return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
  };
  var pad2 = function (n) {
    return (n < 10 ? '0' : '') + n;
  };
  var lines = ['【/docs の選択】作業 ' + items.length + ' 件。上から順に、それぞれの［範囲］まで進めてください。'];
  items.forEach(function (item, index) {
    var title = oneLine(item.title);
    if (title.length > 400) {
      var end = 400;
      var last = title.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      title = title.slice(0, end) + '…';
    }
    var progress = oneLine(item.progress);
    lines.push(
      index + 1 + '. ［範囲: ' + oneLine(item.scopeLabel) + '］' + title + (progress !== '' ? '（途中: ' + progress + '）' : ''),
    );
    var headings = (item.headings || []).map(oneLine).filter(function (h) {
      return h !== '';
    });
    lines.push(
      '   場所: ' + item.path + ':' + item.line + (headings.length > 0 ? '（見出し: ' + headings.join(' › ') + '）' : ''),
    );
    var note = oneLine(item.note);
    if (note !== '') lines.push('   メモ: ' + note);
  });
  var globalNote = String(input.globalNote === undefined || input.globalNote === null ? '' : input.globalNote)
    .replace(/\r\n?/g, '\n')
    .trim();
  if (globalNote !== '') lines.push('全体メモ: ' + globalNote);
  var date = new Date(input.generatedAt);
  var stamp = isNaN(date.getTime())
    ? oneLine(input.generatedAt)
    : date.getFullYear() +
      '-' +
      pad2(date.getMonth() + 1) +
      '-' +
      pad2(date.getDate()) +
      ' ' +
      pad2(date.getHours()) +
      ':' +
      pad2(date.getMinutes());
  lines.push('（一覧の作成: ' + stamp + '）');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const PAGE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f6f3; --surface: #ffffff; --text: #1d1d1b; --muted: #5c5c57;
  --line: #d6d6cf; --line-soft: #e9e9e4;
  --accent: #1d5fc2; --accent-text: #ffffff; --sel: #edf3fd;
  --ok: #1a6b34; --bad: #a32b1c;
  --s-bg: #e0f2e4; --s-tx: #1b5a2b; --m-bg: #faedcc; --m-tx: #6a4800; --l-bg: #fbe1dd; --l-tx: #8a2015;
  --mono: ui-monospace, "Cascadia Mono", Consolas, "SFMono-Regular", Menlo, monospace;
  --pad: 12px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1a1b1d; --surface: #232528; --text: #ecece8; --muted: #a8a9a4;
    --line: #3d4046; --line-soft: #303338;
    --accent: #86b4ff; --accent-text: #0b1a30; --sel: #243142;
    --ok: #8fd6a3; --bad: #f2a69c;
    --s-bg: #1f3a27; --s-tx: #a3dcb1; --m-bg: #3d3214; --m-tx: #ebcd80; --l-bg: #45211d; --l-tx: #f2aaa1;
  }
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 15px/1.6 system-ui, -apple-system, "Segoe UI", "Hiragino Sans", "Yu Gothic UI", Meiryo, sans-serif;
}
.page { max-width: 1400px; min-height: 100vh; margin: 0 auto; padding: 14px var(--pad) 0; display: flex; flex-direction: column; }
h1 { font-size: 20px; line-height: 1.3; margin: 0; }
h2 { font-size: 15px; margin: 0; }
.sub { margin: 2px 0 0; color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 0 14px; }
.notice { margin: 10px 0 0; padding: 8px 12px; border: 1px solid var(--line); border-left: 4px solid var(--m-tx); border-radius: 6px; background: var(--surface); font-size: 13.5px; }
.layout { flex: 1 0 auto; display: flex; flex-direction: column; }
main { flex: 1 0 auto; min-width: 0; }

button, input, select, textarea { font: inherit; color: inherit; }
button { background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 3px 10px; cursor: pointer; transition: background-color .12s, border-color .12s; }
button:hover:not(:disabled) { border-color: var(--muted); }
button:disabled { opacity: .45; cursor: default; }
input[type="search"], input[type="text"], select, textarea { background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px; min-width: 0; }
textarea { display: block; width: 100%; resize: vertical; line-height: 1.5; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; padding: 5px 18px; }
.primary:hover:not(:disabled) { border-color: var(--text); }

.searchrow { position: sticky; top: 0; z-index: 5; background: var(--bg); padding: 10px 0 8px; display: flex; align-items: center; gap: 8px; }
.searchrow label { flex: none; font-size: 13px; color: var(--muted); }
.searchrow input { flex: 1 1 auto; padding: 7px 10px; }
.shown { flex: none; font-size: 13px; color: var(--muted); white-space: nowrap; }
.filters { display: grid; gap: 8px; margin: 0 0 14px; }
.frow { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.flabel { flex: none; min-width: 3.2em; font-size: 13px; color: var(--muted); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { border-radius: 999px; padding: 2px 12px; font-size: 13.5px; }
.chip[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
.chip .n { margin-left: 6px; opacity: .75; font-size: 12px; }
#defScope { flex: 1 1 200px; max-width: 30em; }
.spacer { flex: 1 1 0; }
.small { font-size: 13px; padding: 2px 9px; }

.product { margin: 0 0 18px; }
.product-name { display: flex; align-items: baseline; gap: 8px; margin: 0 0 6px; font-size: 16px; }
.count { flex: none; font-size: 12.5px; font-weight: 400; color: var(--muted); white-space: nowrap; }
.file { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; margin: 0 0 10px; }
.file > summary { list-style: none; display: flex; align-items: center; gap: 8px; padding: 8px 10px; cursor: pointer; border-radius: 8px; }
.file > summary::-webkit-details-marker { display: none; }
.file > summary::before { content: ""; flex: none; width: 7px; height: 7px; margin: 0 3px 2px 3px; border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted); transform: rotate(-45deg); transition: transform .12s; }
.file[open] > summary::before { transform: rotate(45deg); }
.path { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-family: var(--mono); font-size: 13px; font-weight: 600; }
.path-dim { font-weight: 400; color: var(--muted); }
.file-body { border-top: 1px solid var(--line); }
.group + .group { border-top: 1px solid var(--line); }
.crumb { padding: 7px 12px 5px; background: var(--bg); border-bottom: 1px solid var(--line-soft); font-size: 12.5px; font-weight: 600; color: var(--muted); overflow-wrap: anywhere; }
.rows { list-style: none; margin: 0; padding: 0; }
.row { margin-left: calc(var(--d, 0) * 6px); padding: 8px 12px 8px 9px; border-left: 3px solid transparent; transition: background-color .12s; }
.row + .row { border-top: 1px solid var(--line-soft); }
.row.selected { background: var(--sel); border-left-color: var(--accent); }
.pick { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
.pick input { flex: none; width: 18px; height: 18px; margin: 3px 0 0; accent-color: var(--accent); cursor: pointer; }
.title { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.row.expanded .title { display: block; overflow: visible; }
.more { display: block; margin: 2px 0 0 28px; padding: 0 2px; border: 0; background: none; color: var(--accent); font-size: 13px; }
.more:hover { text-decoration: underline; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; margin: 3px 0 0 28px; font-size: 12.5px; color: var(--muted); }
.badge { flex: none; min-width: 1.7em; padding: 0 6px; border-radius: 4px; text-align: center; font-weight: 700; font-size: 12px; line-height: 1.55; }
.size-S { background: var(--s-bg); color: var(--s-tx); }
.size-M { background: var(--m-bg); color: var(--m-tx); }
.size-L { background: var(--l-bg); color: var(--l-tx); }
.badge.prog { background: var(--m-bg); color: var(--m-tx); }
.prog-note { min-width: 0; max-width: 100%; overflow-wrap: anywhere; color: var(--text); }
.date, .lineno { flex: none; white-space: nowrap; font-variant-numeric: tabular-nums; }
.files, .extra { min-width: 0; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.files { font-family: var(--mono); font-size: 12px; }
.detail { margin: 3px 0 0 28px; font-size: 13px; }
.detail > summary { width: fit-content; cursor: pointer; color: var(--muted); border-radius: 4px; }
.detail-body { margin: 5px 0 2px; padding: 8px 10px; background: var(--bg); border: 1px solid var(--line-soft); border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
.row.selected .detail-body { background: var(--surface); }
.opts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin: 8px 0 2px 28px; font-size: 13.5px; }
.num { flex: none; min-width: 1.75em; padding: 0 6px; border-radius: 999px; background: var(--accent); color: var(--accent-text); text-align: center; font-weight: 700; font-size: 12.5px; line-height: 1.75; font-variant-numeric: tabular-nums; }
.opt-label { flex: none; color: var(--muted); }
.opts select { flex: 1 1 200px; max-width: 100%; padding: 3px 6px; }
.opts input { flex: 2 1 200px; padding: 3px 8px; }
.nomatch { margin: 24px 0; text-align: center; color: var(--muted); }

.panel { position: sticky; bottom: 0; z-index: 10; display: flex; flex-direction: column; margin: 12px calc(-1 * var(--pad)) 0; padding: 8px var(--pad) 10px; background: var(--surface); border-top: 1px solid var(--line); box-shadow: 0 -3px 10px rgba(0, 0, 0, .1); }
.panel-head { flex: none; display: flex; align-items: center; gap: 8px; }
.panel-head h2 { flex: 1 1 auto; font-variant-numeric: tabular-nums; }
.status { flex: none; margin: 6px 0 0; font-size: 13.5px; font-weight: 600; }
.status:empty { display: none; }
.status.ok { color: var(--ok); }
.status.bad { color: var(--bad); }
.panel-body { display: none; flex: 0 1 auto; min-height: 0; max-height: 58vh; overflow: auto; margin: 8px -4px 0; padding: 2px 4px 4px; }
.panel.open .panel-body { display: block; }
.panel-body label { display: block; margin: 10px 0 4px; font-size: 13px; color: var(--muted); }
.sel-list { list-style: none; margin: 0; padding: 0; }
.sel-item { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto auto; align-items: center; gap: 4px; padding: 3px 0; }
.sel-item + .sel-item { border-top: 1px solid var(--line-soft); }
.sel-num { min-width: 1.6em; color: var(--muted); font-size: 13px; text-align: right; font-variant-numeric: tabular-nums; }
.sel-title { margin: 0 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 13.5px; }
.sel-item button { width: 28px; height: 28px; padding: 0; line-height: 1; }
.hint { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
#out { min-height: 10em; font-size: 13px; }

@media (min-width: 600px) {
  :root { --pad: 20px; }
}
@media (min-width: 1000px) {
  .page { padding-bottom: 20px; }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 24px; align-items: start; }
  .panel { top: 12px; bottom: auto; max-height: calc(100vh - 24px); margin: 10px 0 0; padding: 14px; border: 1px solid var(--line); border-radius: 10px; box-shadow: none; }
  .panel-body { display: block; max-height: none; }
  #panelToggle { display: none; }
}
`;

const PAGE_BODY = `
<div class="page">
  <header>
    <h1>Docs — 残タスク</h1>
    <p class="sub"><span id="gen"></span><span id="totals"></span></p>
    <p class="notice" id="notice" hidden>件数が多いため、詳細や長い文を省略しています。/docs &lt;製品名&gt; で製品を絞ると全文が出ます。</p>
  </header>
  <div class="layout">
    <main>
      <div class="searchrow">
        <label for="q">検索</label>
        <input id="q" type="search" autocomplete="off" spellcheck="false" placeholder="タイトル・ファイル・見出し・パスで絞り込む">
        <span class="shown" id="shown"></span>
      </div>
      <div class="filters">
        <div class="frow" id="productRow" hidden>
          <span class="flabel">製品</span>
          <div class="chips" id="productChips" role="group" aria-label="製品で絞り込む"></div>
        </div>
        <div class="frow" id="sizeRow" hidden>
          <span class="flabel">サイズ</span>
          <div class="chips" id="sizeChips" role="group" aria-label="サイズで絞り込む"></div>
        </div>
        <div class="frow">
          <label class="flabel" for="defScope">既定の範囲</label>
          <select id="defScope"></select>
          <span class="spacer"></span>
          <button type="button" class="small" id="openAll">すべて開く</button>
          <button type="button" class="small" id="closeAll">すべてたたむ</button>
        </div>
      </div>
      <div id="list"></div>
      <p class="nomatch" id="nomatch" hidden>条件に合うタスクがありません。</p>
    </main>
    <aside class="panel" id="panel" aria-label="選んだタスク">
      <div class="panel-head">
        <h2 id="selCount">選択中 0 件</h2>
        <button type="button" class="small" id="panelToggle" aria-expanded="false" aria-controls="panelBody">順番・メモ</button>
        <button type="button" class="primary" id="copy" disabled>コピー</button>
      </div>
      <p class="status" id="status" aria-live="polite"></p>
      <div class="panel-body" id="panelBody">
        <ol class="sel-list" id="selList"></ol>
        <p class="hint" id="selEmpty">一覧でチェックを入れたタスクが、選んだ順にここへ並びます。</p>
        <label for="gnote">全体メモ</label>
        <textarea id="gnote" rows="2"></textarea>
        <label for="out">貼り付ける文面（コピーできないときは、ここを選んで Ctrl+C）</label>
        <textarea id="out" rows="8" readonly></textarea>
      </div>
    </aside>
  </div>
</div>
`;

/**
 * The page's own script. It is never called in Node: renderHtml() inserts its
 * source text into the page, so it may only use its arguments and browser
 * globals. All task text reaches the DOM through textContent.
 */
function clientMain(formatSelection, SCOPES, DEFAULT_SCOPE) {
  'use strict';
  var doc = document;
  var model = JSON.parse(doc.getElementById('docs-data').textContent);

  function displayName(name) {
    return name === 'plans' ? 'ハーネス（plans）' : name;
  }
  function byId(id) {
    return doc.getElementById(id);
  }
  function make(tag, cls, text) {
    var node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }
  function makeButton(cls, text, act) {
    var b = make('button', cls, text);
    b.type = 'button';
    if (act) b.setAttribute('data-act', act);
    return b;
  }
  function closest(node, selector) {
    return node && node.closest ? node.closest(selector) : null;
  }
  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }
  function stamp(value) {
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value || '');
    return (
      d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    );
  }

  var list = byId('list');
  var searchBox = byId('q');
  var shownEl = byId('shown');
  var noMatch = byId('nomatch');
  var defSel = byId('defScope');
  var panel = byId('panel');
  var panelToggle = byId('panelToggle');
  var selCount = byId('selCount');
  var selList = byId('selList');
  var selEmpty = byId('selEmpty');
  var gnote = byId('gnote');
  var copyBtn = byId('copy');
  var statusEl = byId('status');
  var out = byId('out');

  var scopeLabels = {};
  SCOPES.forEach(function (s) {
    scopeLabels[s.value] = s.label;
  });
  var defaultScope = DEFAULT_SCOPE;

  var tasks = []; // every task, in page order
  var taskById = {};
  var fileStates = [];
  var groupStates = [];
  var productStates = [];
  var order = []; // selected tasks, in the order they were ticked
  var filter = { tokens: [], products: {}, productCount: 0, sizes: {}, sizeCount: 0 };
  var panelOpen = false;

  // ----- header ------------------------------------------------------------

  byId('gen').textContent = '作成 ' + stamp(model.generatedAt);
  byId('totals').textContent = '残り ' + model.totals.open + ' 件 / 完了 ' + model.totals.done + ' 件';
  if (model.truncated && (model.truncated.details || model.truncated.titles)) byId('notice').hidden = false;

  // ----- list (built once) ---------------------------------------------------

  function fillScopes(select, value) {
    SCOPES.forEach(function (s) {
      var option = make('option', '', s.label);
      option.value = s.value;
      select.appendChild(option);
    });
    select.value = value;
  }

  function buildRow(task, productName, filePath, fileState, groupState) {
    var li = make('li', 'row');
    li.setAttribute('data-id', task.id);
    li.style.setProperty('--d', String(Math.min(task.depth || 0, 8)));

    var label = make('label', 'pick');
    var cb = make('input');
    cb.type = 'checkbox';
    cb.id = 'cb-' + task.id;
    var titleEl = make('span', 'title', task.title);
    label.appendChild(cb);
    label.appendChild(titleEl);
    li.appendChild(label);

    var meta = make('div', 'meta');
    if (task.size) meta.appendChild(make('span', 'badge size-' + task.size, task.size));
    if (task.progress) {
      var progBadge = make('span', 'badge prog', '途中');
      progBadge.title = task.progress;
      meta.appendChild(progBadge);
      meta.appendChild(make('span', 'prog-note', task.progress));
    }
    if (task.date) meta.appendChild(make('span', 'date', task.date));
    if (task.files) {
      var filesText = task.files.replace(/`/g, '');
      var filesEl = make('span', 'files', filesText);
      filesEl.title = filesText;
      meta.appendChild(filesEl);
    }
    if (task.extra) {
      var extraEl = make('span', 'extra', task.extra);
      extraEl.title = task.extra;
      meta.appendChild(extraEl);
    }
    meta.appendChild(make('span', 'lineno', 'L' + task.line));
    li.appendChild(meta);

    if (task.detail) {
      var det = make('details', 'detail');
      det.appendChild(make('summary', '', '詳細'));
      det.appendChild(make('div', 'detail-body', task.detail));
      li.appendChild(det);
    }

    return {
      id: task.id,
      data: task,
      path: filePath,
      product: productName,
      sizeKey: task.size || 'none',
      hay: [task.title, task.files, task.progress || '', task.headings.join('\n'), filePath, displayName(productName)].join('\n').toLowerCase(),
      li: li,
      label: label,
      cb: cb,
      titleEl: titleEl,
      more: null,
      opts: null,
      numEl: null,
      scopeSel: null,
      noteInput: null,
      file: fileState,
      group: groupState,
      visible: true,
      selected: false,
      expanded: false,
      scope: defaultScope,
      scopeManual: false,
      note: ''
    };
  }

  function buildList() {
    var frag = doc.createDocumentFragment();
    model.products.forEach(function (product) {
      var section = make('section', 'product');
      var heading = make('h2', 'product-name', displayName(product.name));
      var productCount = make('span', 'count');
      heading.appendChild(productCount);
      section.appendChild(heading);
      var productState = { name: product.name, el: section, countEl: productCount, files: [], total: 0 };
      var prefix = product.name === 'plans' ? 'plans/' : 'dev/' + product.name + '/docs/';

      product.files.forEach(function (file) {
        var details = make('details', 'file');
        details.open = true;
        var summary = make('summary');
        var pathEl = make('span', 'path');
        if (file.path.indexOf(prefix) === 0) {
          pathEl.appendChild(make('span', 'path-dim', prefix));
          pathEl.appendChild(doc.createTextNode(file.path.slice(prefix.length)));
        } else {
          pathEl.textContent = file.path;
        }
        var countEl = make('span', 'count');
        var allBtn = makeButton('small', 'すべて選ぶ', 'file-all');
        allBtn.setAttribute('data-file', String(fileStates.length));
        summary.appendChild(pathEl);
        summary.appendChild(countEl);
        summary.appendChild(allBtn);
        details.appendChild(summary);

        var body = make('div', 'file-body');
        var fileState = { el: details, countEl: countEl, btn: allBtn, tasks: [], vis: 0 };
        var groupState = null;
        var rows = null;
        var lastCrumb = null;
        file.tasks.forEach(function (task) {
          var crumb = task.headings.join(' › ');
          if (groupState === null || crumb !== lastCrumb) {
            groupState = { el: make('div', 'group'), vis: 0 };
            if (crumb) groupState.el.appendChild(make('div', 'crumb', crumb));
            rows = make('ul', 'rows');
            groupState.el.appendChild(rows);
            body.appendChild(groupState.el);
            groupStates.push(groupState);
            lastCrumb = crumb;
          }
          var state = buildRow(task, product.name, file.path, fileState, groupState);
          rows.appendChild(state.li);
          tasks.push(state);
          taskById[state.id] = state;
          fileState.tasks.push(state);
        });
        details.appendChild(body);
        section.appendChild(details);
        fileStates.push(fileState);
        productState.files.push(fileState);
        productState.total += fileState.tasks.length;
      });

      frag.appendChild(section);
      productStates.push(productState);
    });
    list.appendChild(frag);
  }

  // ----- filtering (toggles "hidden"; never rebuilds, never changes the selection) -----

  function matches(t) {
    if (filter.productCount > 0 && !filter.products[t.product]) return false;
    if (filter.sizeCount > 0 && !filter.sizes[t.sizeKey]) return false;
    for (var i = 0; i < filter.tokens.length; i++) {
      if (t.hay.indexOf(filter.tokens[i]) < 0) return false;
    }
    return true;
  }

  function countText(visible, total) {
    return visible === total ? total + ' 件' : visible + ' / ' + total + ' 件';
  }

  function updateFileButtons() {
    fileStates.forEach(function (file) {
      var visible = 0;
      var picked = 0;
      file.tasks.forEach(function (t) {
        if (!t.visible) return;
        visible += 1;
        if (t.selected) picked += 1;
      });
      file.btn.textContent = visible > 0 && picked === visible ? 'すべて外す' : 'すべて選ぶ';
    });
  }

  function applyFilter() {
    var shown = 0;
    fileStates.forEach(function (file) {
      file.vis = 0;
    });
    groupStates.forEach(function (group) {
      group.vis = 0;
    });
    tasks.forEach(function (t) {
      var visible = matches(t);
      if (visible !== t.visible) {
        t.visible = visible;
        t.li.hidden = !visible;
      }
      if (visible) {
        shown += 1;
        t.file.vis += 1;
        t.group.vis += 1;
      }
    });
    groupStates.forEach(function (group) {
      group.el.hidden = group.vis === 0;
    });
    fileStates.forEach(function (file) {
      file.el.hidden = file.vis === 0;
      file.countEl.textContent = countText(file.vis, file.tasks.length);
    });
    productStates.forEach(function (product) {
      var visible = 0;
      product.files.forEach(function (file) {
        visible += file.vis;
      });
      product.el.hidden = visible === 0;
      product.countEl.textContent = countText(visible, product.total);
    });
    noMatch.hidden = shown > 0;
    var active = filter.tokens.length > 0 || filter.productCount > 0 || filter.sizeCount > 0;
    shownEl.textContent = active ? shown + ' 件を表示中' : '';
    updateFileButtons();
    scheduleMeasure(60);
  }

  function addChip(container, text, count, onToggle) {
    var chip = makeButton('chip', text);
    if (count !== null) chip.appendChild(make('span', 'n', String(count)));
    chip.setAttribute('aria-pressed', 'false');
    chip.addEventListener('click', function () {
      var on = chip.getAttribute('aria-pressed') !== 'true';
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      onToggle(on);
      applyFilter();
    });
    container.appendChild(chip);
  }

  function buildControls() {
    fillScopes(defSel, defaultScope);

    if (productStates.length > 1) {
      productStates.forEach(function (product) {
        addChip(byId('productChips'), displayName(product.name), product.total, function (on) {
          filter.products[product.name] = on;
          filter.productCount += on ? 1 : -1;
        });
      });
      byId('productRow').hidden = false;
    }

    var anySize = tasks.some(function (t) {
      return t.sizeKey !== 'none';
    });
    if (anySize) {
      [['S', 'S'], ['M', 'M'], ['L', 'L'], ['none', 'なし']].forEach(function (pair) {
        addChip(byId('sizeChips'), pair[1], null, function (on) {
          filter.sizes[pair[0]] = on;
          filter.sizeCount += on ? 1 : -1;
        });
      });
      byId('sizeRow').hidden = false;
    }
  }

  // ----- long titles: show the "続きを表示" toggle only where the clamp really cuts -----

  var measureTimer = null;
  function measureTitles() {
    var flags = new Array(tasks.length);
    var i;
    var t;
    for (i = 0; i < tasks.length; i++) {
      t = tasks[i];
      if (!t.visible || t.expanded || t.titleEl.clientHeight === 0) flags[i] = null;
      else flags[i] = t.titleEl.scrollHeight - t.titleEl.clientHeight > 1;
    }
    for (i = 0; i < tasks.length; i++) {
      if (flags[i] === null) continue;
      t = tasks[i];
      if (t.more) {
        t.more.hidden = !flags[i];
      } else if (flags[i]) {
        t.more = makeButton('more', '続きを表示', 'more');
        t.more.setAttribute('aria-expanded', 'false');
        t.li.insertBefore(t.more, t.label.nextSibling);
      }
    }
  }
  function scheduleMeasure(delay) {
    if (measureTimer !== null) clearTimeout(measureTimer);
    measureTimer = setTimeout(function () {
      measureTimer = null;
      measureTitles();
    }, delay);
  }

  // ----- selection ---------------------------------------------------------

  function ensureOpts(t) {
    if (t.opts) return;
    var box = make('div', 'opts');
    t.numEl = make('span', 'num');
    t.numEl.title = '進める順番';
    var scopeLabel = make('label', 'opt-label', '範囲');
    scopeLabel.htmlFor = 'sc-' + t.id;
    t.scopeSel = make('select');
    t.scopeSel.id = 'sc-' + t.id;
    fillScopes(t.scopeSel, t.scope);
    var noteLabel = make('label', 'opt-label', 'メモ');
    noteLabel.htmlFor = 'nt-' + t.id;
    t.noteInput = make('input');
    t.noteInput.type = 'text';
    t.noteInput.id = 'nt-' + t.id;
    t.noteInput.autocomplete = 'off';
    t.noteInput.value = t.note;
    box.appendChild(t.numEl);
    box.appendChild(scopeLabel);
    box.appendChild(t.scopeSel);
    box.appendChild(noteLabel);
    box.appendChild(t.noteInput);
    t.li.appendChild(box);
    t.opts = box;
  }

  function setSelected(t, on) {
    t.cb.checked = on;
    if (t.selected === on) return;
    t.selected = on;
    t.li.classList.toggle('selected', on);
    if (on) {
      order.push(t);
      ensureOpts(t);
      t.opts.hidden = false;
    } else {
      var index = order.indexOf(t);
      if (index >= 0) order.splice(index, 1);
      if (t.opts) t.opts.hidden = true;
    }
  }

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }

  function currentText() {
    return formatSelection({
      items: order.map(function (t) {
        return {
          title: t.data.title,
          path: t.path,
          line: t.data.line,
          headings: t.data.headings,
          progress: t.data.progress,
          scopeLabel: scopeLabels[t.scope] || t.scope,
          note: t.note
        };
      }),
      globalNote: gnote.value,
      generatedAt: model.generatedAt
    });
  }

  function updateOutput() {
    var text = currentText();
    if (out.value !== text) {
      out.value = text;
      setStatus('', '');
    }
  }

  function renderPanel(focus) {
    selCount.textContent = '選択中 ' + order.length + ' 件';
    copyBtn.disabled = order.length === 0;
    selEmpty.hidden = order.length > 0;
    selList.textContent = '';
    var frag = doc.createDocumentFragment();
    order.forEach(function (t, index) {
      var li = make('li', 'sel-item');
      li.setAttribute('data-id', t.id);
      li.appendChild(make('span', 'sel-num', String(index + 1)));
      var title = make('span', 'sel-title', t.data.title);
      title.title = t.data.title;
      li.appendChild(title);
      var up = makeButton('', '↑', 'up');
      up.setAttribute('aria-label', '上へ');
      up.title = '上へ';
      up.disabled = index === 0;
      var down = makeButton('', '↓', 'down');
      down.setAttribute('aria-label', '下へ');
      down.title = '下へ';
      down.disabled = index === order.length - 1;
      var remove = makeButton('', '×', 'remove');
      remove.setAttribute('aria-label', '選択から外す');
      remove.title = '選択から外す';
      li.appendChild(up);
      li.appendChild(down);
      li.appendChild(remove);
      frag.appendChild(li);
    });
    selList.appendChild(frag);

    if (!focus) return;
    var items = selList.children;
    var target = null;
    if (focus.id) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].getAttribute('data-id') !== focus.id) continue;
        target = items[i].querySelector('button[data-act="' + focus.act + '"]');
        if (target && target.disabled) target = items[i].querySelector('button:not(:disabled)');
      }
    } else if (items.length > 0) {
      target = items[Math.min(focus.index, items.length - 1)].querySelector('button[data-act="remove"]');
    }
    if (target) target.focus();
  }

  function refresh(focus) {
    order.forEach(function (t, index) {
      t.numEl.textContent = String(index + 1);
    });
    renderPanel(focus);
    updateFileButtons();
    updateOutput();
  }

  function setPanelOpen(on) {
    panelOpen = on;
    panel.classList.toggle('open', on);
    panelToggle.setAttribute('aria-expanded', on ? 'true' : 'false');
    panelToggle.textContent = on ? '閉じる' : '順番・メモ';
  }

  // ----- events --------------------------------------------------------------

  function taskOf(node) {
    var li = closest(node, 'li.row');
    return li ? taskById[li.getAttribute('data-id')] : null;
  }

  list.addEventListener('change', function (event) {
    var t = taskOf(event.target);
    if (!t) return;
    if (event.target === t.cb) {
      setSelected(t, t.cb.checked);
      refresh();
    } else if (event.target === t.scopeSel) {
      t.scope = t.scopeSel.value;
      t.scopeManual = true;
      updateOutput();
    }
  });

  list.addEventListener('input', function (event) {
    var t = taskOf(event.target);
    if (t && event.target === t.noteInput) {
      t.note = t.noteInput.value;
      updateOutput();
    }
  });

  list.addEventListener('click', function (event) {
    var button = closest(event.target, 'button');
    if (!button) return;
    var act = button.getAttribute('data-act');
    if (act === 'file-all') {
      event.preventDefault(); // the button sits inside <summary>; do not fold the section
      var file = fileStates[Number(button.getAttribute('data-file'))];
      var visible = file.tasks.filter(function (t) {
        return t.visible;
      });
      if (visible.length === 0) return;
      var allPicked = visible.every(function (t) {
        return t.selected;
      });
      visible.forEach(function (t) {
        setSelected(t, !allPicked);
      });
      refresh();
    } else if (act === 'more') {
      var t = taskOf(button);
      if (!t) return;
      t.expanded = !t.expanded;
      t.li.classList.toggle('expanded', t.expanded);
      button.textContent = t.expanded ? 'たたむ' : '続きを表示';
      button.setAttribute('aria-expanded', t.expanded ? 'true' : 'false');
    }
  });

  // "toggle" does not bubble: listen in the capture phase for file sections being opened.
  list.addEventListener(
    'toggle',
    function () {
      scheduleMeasure(60);
    },
    true
  );

  selList.addEventListener('click', function (event) {
    var button = closest(event.target, 'button');
    var li = closest(button, 'li');
    if (!button || !li) return;
    var t = taskById[li.getAttribute('data-id')];
    var index = order.indexOf(t);
    if (index < 0) return;
    var act = button.getAttribute('data-act');
    if (act === 'up' && index > 0) {
      order.splice(index, 1);
      order.splice(index - 1, 0, t);
      refresh({ id: t.id, act: 'up' });
    } else if (act === 'down' && index < order.length - 1) {
      order.splice(index, 1);
      order.splice(index + 1, 0, t);
      refresh({ id: t.id, act: 'down' });
    } else if (act === 'remove') {
      setSelected(t, false);
      refresh({ index: index });
    }
  });

  searchBox.addEventListener('input', function () {
    var words = searchBox.value.toLowerCase().split(/\s+/);
    filter.tokens = words.filter(function (w) {
      return w !== '';
    });
    applyFilter();
  });

  defSel.addEventListener('change', function () {
    defaultScope = defSel.value;
    tasks.forEach(function (t) {
      if (t.scopeManual) return;
      t.scope = defaultScope;
      if (t.scopeSel) t.scopeSel.value = defaultScope;
    });
    updateOutput();
  });

  function setAllOpen(on) {
    fileStates.forEach(function (file) {
      file.el.open = on;
    });
  }
  byId('openAll').addEventListener('click', function () {
    setAllOpen(true);
  });
  byId('closeAll').addEventListener('click', function () {
    setAllOpen(false);
  });

  panelToggle.addEventListener('click', function () {
    setPanelOpen(!panelOpen);
  });

  gnote.addEventListener('input', updateOutput);

  copyBtn.addEventListener('click', function () {
    if (order.length === 0) return;
    updateOutput();
    // The async clipboard API is not available in the pane; execCommand needs the text
    // selected in a visible textarea, so the panel is opened for the moment of copying.
    var wasOpen = panelOpen;
    setPanelOpen(true);
    out.focus();
    out.select();
    out.setSelectionRange(0, out.value.length);
    var ok = false;
    try {
      ok = doc.execCommand('copy');
    } catch (error) {
      ok = false;
    }
    if (ok) {
      setStatus('コピーしました。チャットに貼り付けてください。', 'ok');
      if (!wasOpen) setPanelOpen(false);
      copyBtn.focus();
    } else {
      setStatus('コピーできませんでした。下の文面を選択してあります。Ctrl+C を押してください。', 'bad');
    }
  });

  window.addEventListener('resize', function () {
    scheduleMeasure(150);
  });

  // ----- start ---------------------------------------------------------------

  buildList();
  buildControls();
  applyFilter();
  refresh();
  measureTitles();
}

/** JSON made safe for a <script> element: no "<", ">", "&", U+2028 or U+2029 survives. */
export function escapeJsonForHtml(json) {
  return json.replace(UNSAFE_IN_SCRIPT, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** Renders the model as one self-contained HTML document (no size check). */
export function renderHtml(model) {
  const data = escapeJsonForHtml(JSON.stringify(model));
  const scopes = escapeJsonForHtml(JSON.stringify(SCOPES));
  const script = `(${clientMain.toString()})(${formatSelection.toString()}, ${scopes}, ${JSON.stringify(DEFAULT_SCOPE)});`;
  return [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Docs — 残タスク</title>',
    `<style>${PAGE_CSS}</style>`,
    '</head>',
    `<body>${PAGE_BODY}`,
    `<script id="docs-data" type="application/json">${data}</script>`,
    `<script>${script}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function mapTasks(model, fn) {
  return {
    ...model,
    products: model.products.map((product) => ({
      ...product,
      files: product.files.map((file) => ({ ...file, tasks: file.tasks.map(fn) })),
    })),
  };
}

function dropDetails(model) {
  let changed = false;
  const next = mapTasks(model, (task) => {
    if (task.detail === '') return task;
    changed = true;
    return { ...task, detail: '' };
  });
  next.truncated = { ...model.truncated, details: model.truncated.details || changed };
  return next;
}

function cutTitles(model, max) {
  let changed = false;
  const next = mapTasks(model, (task) => {
    if (task.title.length <= max) return task;
    changed = true;
    return { ...task, title: cut(task.title, max - 1) + '…' };
  });
  next.truncated = { ...model.truncated, titles: model.truncated.titles || changed };
  return next;
}

/**
 * Renders the board within `maxBytes`. When the full page is too large it
 * drops every detail, then cuts titles to 160 and to 80 characters (the last
 * one is an ellipsis). Returns { html, bytes, model, warnings } with the model
 * that was actually embedded; throws DocsError when nothing fits.
 */
export function fitBoard(model, maxBytes = MAX_BOARD_BYTES) {
  const steps = [
    { apply: dropDetails, warning: '件数が多いため、各タスクの詳細を省きました。' },
    ...TITLE_CUTS.map((max) => ({
      apply: (m) => cutTitles(m, max),
      warning: `件数が多いため、長いタイトルを ${max} 文字に切りました。`,
    })),
  ];
  const warnings = [];
  let current = model;
  let html = renderHtml(current);
  let bytes = Buffer.byteLength(html, 'utf8');
  for (const step of steps) {
    if (bytes <= maxBytes) break;
    const next = step.apply(current);
    const changed =
      next.truncated.details !== current.truncated.details || next.truncated.titles !== current.truncated.titles;
    current = next;
    if (changed || step.apply !== dropDetails) warnings.push(step.warning);
    html = renderHtml(current);
    bytes = Buffer.byteLength(html, 'utf8');
  }
  if (bytes > maxBytes) {
    throw new DocsError(`board too large (${bytes} bytes > ${maxBytes}). Run with a product name to narrow it.`);
  }
  return { html, bytes, model: current, warnings };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = [
  '使い方:',
  '  node .claude/scripts/docs.mjs build [<製品名>|plans] [--root <dir>] [--out <file>]   残タスクの一覧ページを作る',
  '  node .claude/scripts/docs.mjs list  [<製品名>|plans] [--root <dir>] [--json]         残タスクを文字で出す',
  '  node .claude/scripts/docs.mjs clean [--root <dir>]                             tmp/docs/board.html を消す（--root が無ければ今いるフォルダ）',
].join('\n');

export function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) throw new UsageError('コマンドがありません。');
  if (!['build', 'list', 'clean'].includes(cmd)) throw new UsageError(`知らないコマンドです: ${cmd}`);
  const args = { cmd, product: undefined, root: undefined, out: undefined, json: false };
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--root' || (arg === '--out' && cmd === 'build')) {
      const value = rest[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) throw new UsageError(`${arg} には値が要ります。`);
      args[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--json' && cmd === 'list') {
      args.json = true;
    } else if (arg.startsWith('-')) {
      throw new UsageError(`${cmd} では使えないオプションです: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > (cmd === 'clean' ? 0 : 1)) throw new UsageError('引数が多すぎます。');
  if (positional.length === 1) args.product = positional[0];
  return args;
}

function runBuild(args, root, io) {
  const defaultOut = path.join(args.tmpBase, 'tmp', 'docs', 'board.html');
  const model = buildModel(scan(root, args.product), { root });
  if (model.totals.open === 0) {
    if (args.out === undefined) fs.rmSync(defaultOut, { force: true });
    io.out('EMPTY (no open tasks under plans/ or dev/*/docs)');
    return 0;
  }
  const board = fitBoard(model);
  for (const warning of board.warnings) io.err(`WARNING: ${warning}`);
  const outFile = args.out === undefined ? defaultOut : path.resolve(args.out);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, board.html, 'utf8');
  const totals = board.model.totals;
  io.out(`BOARD ${toPosix(outFile)} (${totals.open} open tasks, ${totals.files} files, ${totals.products} products)`);
  return 0;
}

function runList(args, root, io) {
  const model = buildModel(scan(root, args.product), { root });
  if (args.json) {
    io.out(JSON.stringify(model, null, 2));
    return 0;
  }
  for (const product of model.products) {
    for (const file of product.files) {
      for (const task of file.tasks) {
        const note = task.progress ? `  （途中: ${cut(task.progress, 100)}）` : '';
        io.out(`${file.path}:${task.line}  [${task.size || '-'}] ${cut(task.title, 100)}${note}`);
      }
    }
  }
  io.out(`TOTAL ${model.totals.open} open, ${model.totals.done} done`);
  return 0;
}

function runClean(base, io) {
  const tmpDir = path.join(base, 'tmp');
  const target = path.join(tmpDir, 'docs');
  try {
    fs.lstatSync(target);
  } catch {
    io.out('NOTHING');
    return 0;
  }
  // Delete only what really lives inside <base>/tmp/ (a link pointing elsewhere is refused).
  let rel;
  try {
    rel = path.relative(fs.realpathSync(tmpDir), fs.realpathSync(target));
  } catch (error) {
    throw new DocsError(`tmp/docs を確かめられないため消しませんでした: ${error.message}`);
  }
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new DocsError(`tmp/docs が ${toPosix(tmpDir)} の外を指しているため消しませんでした。`);
  }
  // <base> may be any session folder, so remove only the board, and the folder only if it is then empty.
  fs.rmSync(path.join(target, 'board.html'), { force: true });
  if (fs.readdirSync(target).length === 0) fs.rmdirSync(target);
  io.out('CLEANED');
  return 0;
}

const CONSOLE_IO = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/** Runs the CLI and returns the exit code (0 ok, 1 error, 2 usage). */
export function main(argv, io = CONSOLE_IO) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`${error.message}\n${USAGE}`);
    return 2;
  }
  const root = args.root === undefined ? defaultRoot() : path.resolve(args.root);
  // The board goes under the session's own folder (the cwd): the app's browser runs a page's
  // scripts only for files inside the session's folders, and a worktree session is not the root.
  args.tmpBase = args.root === undefined ? process.cwd() : root;
  try {
    if (args.cmd === 'build') return runBuild(args, root, io);
    if (args.cmd === 'list') return runList(args, root, io);
    return runClean(args.tmpBase, io);
  } catch (error) {
    io.err(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const invoked = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
