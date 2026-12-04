#!/usr/bin/env node
// SessionStart hook: inject the resume context into Claude's context.
//   the workspace root + the env copy and auto-merge switches + the head of todo.md + the latest
//   session report (from the newest tasks/YYYY-MM/DD.md that has one) + a digest of the document
//   folders (plans/ and every dev/<product>/kanban/) + what is left in tmp/
// Input: Claude Code hook event JSON on stdin. Fail-open.
//
// Budget: every block, label line included, is hard-clipped to its own fixed number of characters
// (JS string length), head kept:
//   head 1,100 (root line 160 + ENV COPY label 19 + env copy line 500 + AUTO MERGE label 21 + auto-merge line 400)
//   + todo 5,000 + report 1,500 + documents 1,800 + tmp 500 = 9,900
// The five blocks are joined by four newlines, so the output is at most 9,904 characters: under the
// 10,000-character cap Claude Code puts on additionalContext, whatever the files hold.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { projectRoot } = require('./lib/journal-util');
const { readEnvCopyMode } = require('./lib/env-copy-mode');
const { readAutoMergeMode } = require('./lib/auto-merge-mode');

const ROOT_LINE_MAX = 160; // the first line, "=== CONTEXT: workspace root <path> ==="
const ENV_LABEL = '\n\n=== ENV COPY ===\n';
const ENV_MAX = 500; // the env copy line
const AUTO_LABEL = '\n\n=== AUTO MERGE ===\n';
const AUTO_MAX = 400; // the auto-merge line
const BUDGET = {
  head: ROOT_LINE_MAX + ENV_LABEL.length + ENV_MAX + AUTO_LABEL.length + AUTO_MAX,
  todo: 5000,
  report: 1500,
  documents: 1800,
  tmp: 500,
};
const REPORT_HEADING = /^## \d\d:\d\d .*$/gm; // "## HH:MM セッションレポート — ..." written by /save-session
const SCAN_DAYS = 30; // how many journal day-files back to look for a report
const MONTH_DIR = /^\d{4}-\d{2}$/; // tasks/YYYY-MM/
const DAY_FILE = /^\d{2}\.md$/; // tasks/YYYY-MM/DD.md

let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', () => {
  let payload = {};
  try {
    payload = JSON.parse(data);
  } catch {
    /* defaults */
  }
  const root = projectRoot(payload);
  const tasks = path.join(root, 'tasks');

  const load = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  const label = (name) => `\n=== ${name} ===\n`;
  const block = (name, text, budget) => clipChars(label(name) + text, budget);

  // Each part of the head is clipped to its own share, so a long root path cannot push another part out.
  const head = rootLine(root) + ENV_LABEL + clipChars(envCopyLine(root), ENV_MAX) + AUTO_LABEL + clipChars(autoMergeLine(root), AUTO_MAX);
  const out = [
    clipChars(head, BUDGET.head),
    block('TODO', load(() => fs.readFileSync(path.join(tasks, 'todo.md'), 'utf8')) ?? '(no todo recorded yet)', BUDGET.todo),
    block('LATEST SESSION REPORT', load(() => latestReport(tasks)) ?? '(no session report saved yet)', BUDGET.report),
  ];
  const documents = load(() => documentsDigest(root, BUDGET.documents - label('DOCUMENTS').length));
  if (documents) out.push(block('DOCUMENTS', documents, BUDGET.documents));
  const leftovers = tmpLeftovers(path.join(root, 'tmp'));
  if (leftovers) out.push(block('TMP LEFTOVERS', leftovers, BUDGET.tmp));
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: out.join('\n').toWellFormed() } }));
  process.exit(0);
});

const slashed = (p) => p.split(path.sep).join('/');

// The commands call the harness scripts by absolute path, so the first line names the root.
function rootLine(root) {
  const open = '=== CONTEXT: workspace root ';
  const close = ' ===';
  return open + clipLine(slashed(root), ROOT_LINE_MAX - open.length - close.length) + close;
}

function envCopyLine(root) {
  const mode = readEnvCopyMode(root);
  const script = path.join(root, '.claude', 'scripts', 'env-copy.mjs').split(path.sep).join('/');
  if (mode.on) {
    return `ENV COPY: ON — copy a product's .env into its worktree only via \`node "${script}" copy <product> <worktree>\`; never cp or read it (/env-copy off to stop).`;
  }
  return `ENV COPY: OFF${mode.error ? ` (${mode.error})` : ''} — never copy .env into worktrees (only the owner can allow it, by typing /env-copy on).`;
}

function autoMergeLine(root) {
  const mode = readAutoMergeMode(root);
  const script = path.join(root, '.claude', 'scripts', 'auto-merge.mjs').split(path.sep).join('/');
  if (mode.on) {
    return (
      'AUTO MERGE: ON — a dev/<product> PR may be merged only when CI checks exist on its head commit and all passed, ' +
      `via \`node "${script}" merge <product> <PR#> <head-sha>\` (steps: .claude/commands/auto-merge.md); ` +
      'never gh pr merge; workspace PRs stay with the owner'
    );
  }
  return `AUTO MERGE: OFF${mode.error ? ` (${mode.error})` : ''} — the owner merges every PR`;
}

// The report is the single home of "next steps / on hold". Walk the day files tasks/YYYY-MM/DD.md
// newest first and return the last "## HH:MM" report section of the first file that has one, tagged
// with its path — so a report saved yesterday (or last week) is still injected today. Everything
// else in tasks/ (todo.md, stray files or dirs) is not a journal entry and is skipped.
function latestReport(tasks) {
  const names = (dir, keep) =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter(keep)
      .map((e) => e.name)
      .sort()
      .reverse();
  const files = [];
  for (const m of names(tasks, (e) => e.isDirectory() && MONTH_DIR.test(e.name))) {
    for (const d of names(path.join(tasks, m), (e) => e.isFile() && DAY_FILE.test(e.name))) files.push(path.join(tasks, m, d));
    if (files.length >= SCAN_DAYS) break;
  }
  for (const f of files.slice(0, SCAN_DAYS)) {
    const text = fs.readFileSync(f, 'utf8');
    const heads = [...text.matchAll(REPORT_HEADING)];
    if (!heads.length) continue;
    const rel = path.relative(path.dirname(tasks), f).split(path.sep).join('/');
    return `[${rel}]\n` + text.slice(heads[heads.length - 1].index);
  }
  return null;
}

// plans/ and every dev/<product>/kanban/ are the document folders, each its own local-only git
// repository (.claude/scripts/docs-repo.mjs). One entry per folder that exists: a header line with
// its counts, then its top-level folders, most recently modified first. Read-only, and bounded:
// a symlink or junction is never followed, a walk stops after DOCS_SCAN_MAX files, a file is read
// up to DOCS_READ_MAX bytes, and git gets GIT_TIMEOUT_MS.
const DOCS_SCAN_MAX = 2000; // files (and folders) counted in one document folder before its walk stops
const DOCS_READ_MAX = 512 * 1024; // bytes read from one *.md when counting open tasks
const DOCS_SKIP = /^(?:\..*|node_modules|_archive)$/; // never counted, never entered (.git is one of the dot names)
const DOCS_NAME_MAX = 40; // a folder name inside a "  <name>/ (<files>)" row
const DOCS_MORE_MAX = 16; // room kept for an entry's "  … N more" line
const GIT_TIMEOUT_MS = 2000;
const OPEN_TASK = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[ \][ \t]+\S/; // an open Markdown task line, "- [ ] ..."
const CODE_FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

// `room` is what the block has left for text once its label is taken off.
function documentsDigest(root, room) {
  const init = (rel) => `node "${slashed(root)}/.claude/scripts/docs-repo.mjs" init ${rel}`;
  const isDir = (p) => {
    try {
      return fs.lstatSync(p).isDirectory(); // false for a symlink or junction
    } catch {
      return false;
    }
  };
  const rels = isDir(path.join(root, 'plans')) ? ['plans'] : [];
  let products = [];
  try {
    products = fs
      .readdirSync(path.join(root, 'dev'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    /* no dev/ yet */
  }
  for (const p of products) if (isDir(path.join(root, 'dev', p, 'kanban'))) rels.push(`dev/${p}/kanban`);
  if (!rels.length) return `none yet — create plans/ with: ${init('plans')}`;

  const git = { down: false };
  const entries = [];
  let used = 0;
  for (const rel of rels) {
    if (used > room) break; // nothing from here on could be shown
    let entry = null;
    try {
      entry = documentsEntry(root, rel, init, git);
    } catch {
      /* a folder that cannot be read prints nothing */
    }
    if (!entry) continue;
    entries.push(entry);
    used += entry.header.length + 1;
  }
  if (!entries.length) return null;

  // Every header comes first. What is left is dealt out one folder row per entry in turn, so a
  // large plans/ cannot crowd the kanban folders out; rows that do not fit are counted instead.
  let left = room - used - DOCS_MORE_MAX * entries.filter((e) => e.rows.length).length;
  const shown = entries.map(() => 0);
  for (let k = 0, added = true; added; k++) {
    added = false;
    entries.forEach((e, i) => {
      if (shown[i] !== k || k >= e.rows.length || e.rows[k].length + 1 > left) return;
      left -= e.rows[k].length + 1;
      shown[i]++;
      added = true;
    });
  }
  return entries
    .flatMap((e, i) => [e.header, ...e.rows.slice(0, shown[i]), ...(shown[i] < e.rows.length ? [`  … ${e.rows.length - shown[i]} more`] : [])])
    .join('\n');
}

function documentsEntry(root, rel, init, git) {
  const dir = path.join(root, rel);
  const kanban = rel !== 'plans';
  const scan = scanDocuments(dir, kanban);
  const n = (count) => `${count}${scan.cut ? '+' : ''}`; // "2000+": the walk stopped at the limit
  let header = `${rel}/ — ${n(scan.files)} files in ${n(scan.folders)} folders`;
  if (kanban) header += `, open tasks: ${n(scan.tasks)}`;
  else if (scan.drafts > 0) header += `, drafts in _inbox: ${n(scan.drafts)}`;
  if (!fs.existsSync(path.join(dir, '.git'))) {
    header += `, not a repository yet — run: ${init(rel)}`;
  } else {
    const unsaved = unsavedChanges(dir, git);
    if (unsaved !== 0) header += `, unsaved changes: ${unsaved}`;
  }
  const rows = scan.top
    .filter((g) => g.name !== '_inbox')
    .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? -1 : 1))
    .map((g) => `  ${clipLine(g.name, DOCS_NAME_MAX)}/ (${g.files}${g.done ? '' : '+'})`);
  return { header, rows };
}

// Count the files and folders under one document folder. Entry types come from readdir itself, so a
// symlink or junction is neither a file nor a folder here and is never followed.
function scanDocuments(dir, countTasks) {
  const scan = { files: 0, folders: 0, tasks: 0, drafts: 0, cut: false, top: [] };
  const buf = countTasks ? Buffer.allocUnsafe(DOCS_READ_MAX) : null;
  const mtime = (p) => {
    try {
      return fs.lstatSync(p).mtimeMs;
    } catch {
      return 0;
    }
  };
  // `group` is the top-level folder being walked (null at the top level itself).
  const walk = (d, group) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (scan.cut) return;
      if (DOCS_SKIP.test(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (scan.folders >= DOCS_SCAN_MAX) return void (scan.cut = true);
        scan.folders++;
        if (!group) {
          scan.top.push({ name: e.name, files: 0, mtime: mtime(p), done: false });
          continue;
        }
        group.mtime = Math.max(group.mtime, mtime(p));
        walk(p, group);
      } else if (e.isFile()) {
        if (scan.files >= DOCS_SCAN_MAX) return void (scan.cut = true);
        scan.files++;
        if (group) {
          group.files++;
          group.mtime = Math.max(group.mtime, mtime(p));
          if (group.name === '_inbox') scan.drafts++;
        }
        if (buf && /\.md$/i.test(e.name)) scan.tasks += openTasks(p, buf);
      }
    }
  };
  walk(dir, null);
  // Walk the most recently touched folders first: if the limit stops the walk, the folders listed
  // first are the ones that were counted in full.
  scan.top.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? -1 : 1));
  for (const group of scan.top) {
    if (scan.cut) break;
    walk(path.join(dir, group.name), group);
    group.done = !scan.cut;
  }
  return scan;
}

// Open task lines in the first DOCS_READ_MAX bytes of one Markdown file. A line inside a fenced code
// block is an example, not a task.
function openTasks(file, buf) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    let count = 0;
    let fence = null; // the marker that opened the code block we are in
    const text = buf.toString('utf8', 0, read);
    for (const line of (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\r|\n/)) {
      const m = CODE_FENCE.exec(line);
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
      } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) fence = m[1];
      else if (OPEN_TASK.test(line)) count++;
    }
    return count;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* nothing to do */
      }
    }
  }
}

// Lines of `git status --porcelain`, or "?" when git cannot say. Once git has failed to run (not
// installed, timed out) it is not started again, so a hanging git costs one timeout, not one per folder.
function unsavedChanges(dir, git) {
  if (git.down) return '?';
  const r = spawnSync('git', ['--no-optional-locks', '-C', dir, 'status', '--porcelain'], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (r.error) git.down = true;
  if (r.error || r.status !== 0) return '?';
  return r.stdout.split('\n').filter(Boolean).length;
}

// tmp/ is delete-after-use. Report what is left so it gets cleaned, but never delete here: a
// parallel session may still be using those files. Listing only — no recursion beyond sizes.
const TMP_LIST_MAX = 10;
function tmpLeftovers(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  if (!entries.length) return null;
  const sizeOf = (p) => {
    try {
      const st = fs.statSync(p);
      if (!st.isDirectory()) return st.size;
      return fs.readdirSync(p).reduce((a, n) => a + sizeOf(path.join(p, n)), 0);
    } catch {
      return 0;
    }
  };
  const now = Date.now();
  const rows = entries.map((e) => {
    const p = path.join(dir, e.name);
    let age = 0;
    try {
      age = Math.floor((now - fs.statSync(p).mtimeMs) / 86400000);
    } catch {
      /* unreadable entry: age 0 */
    }
    return { name: e.name + (e.isDirectory() ? '/' : ''), size: sizeOf(p), age };
  });
  rows.sort((a, b) => b.size - a.size);
  const kb = (n) => `${Math.max(1, Math.round(n / 1024))} KB`;
  const total = rows.reduce((a, r) => a + r.size, 0);
  const lines = rows.slice(0, TMP_LIST_MAX).map((r) => `- tmp/${r.name}  ${kb(r.size)}  ${r.age}d old`);
  if (rows.length > TMP_LIST_MAX) lines.push(`- … ${rows.length - TMP_LIST_MAX} more`);
  return (
    `tmp/ holds ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'} (${kb(total)}). tmp/ is delete-after-use: ` +
    `delete what an earlier session of yours left once it is no longer needed; ask before deleting anything you cannot attribute.\n` +
    lines.join('\n')
  );
}

// Cut to at most `max` characters (JS string length), never through a surrogate pair; the mark is
// counted inside `max`.
function cut(text, max, mark) {
  if (text.length <= max) return text;
  let end = Math.max(0, max - mark.length);
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return text.slice(0, end) + mark;
}
const clipChars = (text, max) => cut(text, max, '\n[trimmed]');
const clipLine = (text, max) => cut(text, max, '\u2026');
