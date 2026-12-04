// node --test .claude/hooks/lib/session-start.test.js
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'session-start.js');

const roots = [];
after(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));

// `prepare(root)` runs after the files are written and before the hook: file times, git init, links.
function inject(files, prepare) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  if (prepare) prepare(root);
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd: root, session_id: 'abcd1234' }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
}

const report = (title, next) => `## 10:00 セッションレポート — ${title}\n\n**次にやること**: ${next}\n`;

test('a report saved on an earlier day is injected today', () => {
  const ctx = inject({
    'tasks/2026-09/27.md': '# 2026-09-27\n\n' + report('前回の結論', 'NEXT-FROM-OLD-DAY'),
    'tasks/2026-09/29.md': '# 2026-09-29\n\n- 09:00:00 [aaaaaaaa] SESSION START (startup)\n',
  });
  assert.match(ctx, /NEXT-FROM-OLD-DAY/);
  assert.match(ctx, /tasks\/2026-09\/27\.md/);
});

test('the newest report wins, across days and within a file', () => {
  const ctx = inject({
    'tasks/2026-08/31.md': report('古い', 'OLDEST'),
    'tasks/2026-09/01.md': report('中', 'MIDDLE-A') + '\n' + report('新しい', 'NEWEST'),
  });
  assert.match(ctx, /NEWEST/);
  assert.doesNotMatch(ctx, /OLDEST|MIDDLE-A/);
});

test('legacy marker lines left in old day files are not mistaken for a report', () => {
  const ctx = inject({ 'tasks/2026-09/29.md': '- 09:00:00 [aaaaaaaa] SESSION START (startup)\n' });
  assert.match(ctx, /no session report saved yet/);
  assert.doesNotMatch(ctx, /SESSION START/);
});

test('no tasks directory at all still injects a well-formed context', () => {
  const ctx = inject({});
  assert.match(ctx, /no session report saved yet/);
  assert.match(ctx, /no todo recorded yet/);
});

test('todo is injected alongside the report; a leftover session-state.md is not', () => {
  const ctx = inject({
    'tasks/session-state.md': 'STATE-POINTER',
    'tasks/todo.md': 'TODO-ITEM',
    'tasks/2026-09/29.md': report('x', 'y'),
  });
  assert.match(ctx, /TODO-ITEM/);
  assert.doesNotMatch(ctx, /STATE-POINTER|SESSION STATE/);
});

const ROOT_LINE_MAX = 160;
const ENV_LABEL = '\n\n=== ENV COPY ===\n';
const ENV_MAX = 500;
const AUTO_LABEL = '\n\n=== AUTO MERGE ===\n';
const AUTO_MAX = 400;
const ENV_SHARE = ROOT_LINE_MAX + ENV_LABEL.length + ENV_MAX; // the head block before the auto-merge part; that part must not eat into it
const BUDGETS = { HEAD: ENV_SHARE + AUTO_LABEL.length + AUTO_MAX, TODO: 5000, 'LATEST SESSION REPORT': 1500, DOCUMENTS: 1800, 'TMP LEFTOVERS': 500 };
const TOTAL_MAX = Object.values(BUDGETS).reduce((a, n) => a + n, 0) + Object.keys(BUDGETS).length - 1; // 9,900 + the 4 joining newlines
// Blocks are joined by one newline and every block after the first opens with "\n=== LABEL ===".
function blockSizes(ctx) {
  const cuts = Object.keys(BUDGETS)
    .slice(1)
    .map((label) => [label, ctx.indexOf(`\n\n=== ${label} ===\n`)])
    .filter(([, i]) => i >= 0)
    .sort((a, b) => a[1] - b[1]);
  const sizes = { HEAD: cuts[0][1] };
  cuts.forEach(([label, i], k) => (sizes[label] = (k + 1 < cuts.length ? cuts[k + 1][1] : ctx.length) - (i + 1)));
  return sizes;
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('with every section at its maximum, each block stays within its budget and the total under 10,000', () => {
  const big = (unit, n) => unit.repeat(n);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));
  roots.push(base);
  const root = path.join(base, ...Array.from({ length: 14 }, () => big('深い😀', 20)));
  assert.ok(root.length > 1000, 'the root path alone must overflow every part of the head');
  const files = {
    '.claude/env-copy.json': '{"enabled":true}',
    '.claude/auto-merge.json': '{"enabled":true}',
    'tasks/todo.md': '## Now\n' + big('- 😀やること\n', 4000),
    'tasks/2026-09/29.md': '## 10:00 セッションレポート — ' + big('😀報告', 5000),
    'dev/😀製品/kanban/board.md': big('- [ ] 😀作業\n', 50),
  };
  for (let i = 0; i < 30; i++) files[`plans/${big('😀議題', 20)}${i}/doc.md`] = 'x';
  for (let i = 0; i < 12; i++) files[`tmp/${big('😀', 40)}${i}.log`] = 'x';
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: root }), env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  const sizes = blockSizes(ctx);
  assert.deepStrictEqual(Object.keys(sizes).sort(), Object.keys(BUDGETS).sort());
  for (const [label, n] of Object.entries(sizes)) assert.ok(n <= BUDGETS[label], `${label}: ${n} > ${BUDGETS[label]}`);
  for (const [label, n] of Object.entries(sizes)) assert.ok(n > BUDGETS[label] - 10, `oversized inputs must fill every budget — ${label}: ${n}`);
  assert.strictEqual(TOTAL_MAX, 9904);
  assert.ok(ctx.length <= TOTAL_MAX && ctx.length < 10000, `total ${ctx.length}`);
  assert.doesNotMatch(ctx, LONE_SURROGATE);
  assert.match(ctx, /^=== CONTEXT: workspace root \S+… ===\n\n=== ENV COPY ===\nENV COPY: ON/);
  assert.match(ctx, /=== AUTO MERGE ===\nAUTO MERGE: ON/);
  assert.match(ctx, /=== DOCUMENTS ===\nplans\/ — 30 files in 30 folders, not a repository yet — run: node "/);
  const envAt = ctx.indexOf(ENV_LABEL);
  assert.ok(envAt <= ROOT_LINE_MAX && envAt > ROOT_LINE_MAX - 3, `root line: ${envAt}`);
  const autoAt = ctx.indexOf(AUTO_LABEL);
  assert.ok(autoAt <= ENV_SHARE, `root line + env copy part: ${autoAt} > ${ENV_SHARE}`);
  assert.ok(autoAt > ENV_SHARE - 5, 'the root line and the env copy line must each still be given their whole share');
  const autoLen = sizes.HEAD - autoAt - AUTO_LABEL.length;
  assert.ok(autoLen <= AUTO_MAX && autoLen > AUTO_MAX - 3, `auto-merge line: ${autoLen}`);
});

const reportBlock = (ctx) => ctx.split('=== LATEST SESSION REPORT ===\n')[1].split('\n\n=== ')[0];

test('non-journal entries in tasks/ are never mistaken for a day file', () => {
  const ctx = inject({
    'tasks/todo.md': report('todo', 'FROM-TODO'),
    'tasks/notes/01.md': report('stray dir', 'FROM-NOTES-DIR'),
    'tasks/2026-10': report('a file named like a month', 'FROM-MONTH-FILE'),
    'tasks/2026-09/readme.txt': report('not a day file', 'FROM-README'),
    'tasks/2026-09/30.md/inner.md': report('a dir named like a day', 'FROM-DAY-DIR'),
    'tasks/2026-09/28.md': report('本物', 'REAL-DAY'),
  });
  const block = reportBlock(ctx);
  assert.match(block, /^\[tasks\/2026-09\/28\.md\]/);
  assert.match(block, /REAL-DAY/);
  assert.doesNotMatch(block, /FROM-/);
});

test('leftovers in tmp/ are reported with size, not deleted', () => {
  const ctx = inject({ 'tmp/probe/run.log': 'x'.repeat(4096), 'tmp/old.txt': 'y' });
  assert.match(ctx, /=== TMP LEFTOVERS ===/);
  assert.match(ctx, /tmp\/probe\/  4 KB/);
  assert.match(ctx, /tmp\/old\.txt/);
  assert.match(ctx, /delete-after-use/);
});

test('an empty or missing tmp/ adds no leftovers block', () => {
  assert.doesNotMatch(inject({}), /TMP LEFTOVERS/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.claude'));
  fs.mkdirSync(path.join(root, 'tmp'));
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: root }), env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8' });
  assert.doesNotMatch(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /TMP LEFTOVERS/);
});

const lastRoot = () => roots[roots.length - 1].split(path.sep).join('/');

test('the first line names the workspace root as an absolute path with forward slashes', () => {
  const ctx = inject({});
  assert.ok(ctx.startsWith(`=== CONTEXT: workspace root ${lastRoot()} ===\n\n=== ENV COPY ===\n`), ctx.slice(0, 200));
  assert.ok(path.isAbsolute(lastRoot()) && !lastRoot().includes('\\'), lastRoot());
});

const docsBlock = (ctx) => ctx.split('=== DOCUMENTS ===\n')[1].split('\n\n=== ')[0];
const initCmd = (rel) => `node "${lastRoot()}/.claude/scripts/docs-repo.mjs" init ${rel}`;
const notRepo = (rel) => `, not a repository yet — run: ${initCmd(rel)}`;
// Set the modification time of each path to `days` ago. Changing a file's time leaves its folder's alone.
function age(root, times) {
  for (const [rel, days] of Object.entries(times)) {
    const t = new Date(Date.now() - days * 86400000);
    fs.utimesSync(path.join(root, rel), t, t);
  }
}
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const gitInit = (dir) => assert.strictEqual(spawnSync('git', ['init', '-q', dir]).status, 0);

test('documents: with no document folder at all, one line names the command that creates plans/', () => {
  assert.strictEqual(docsBlock(inject({})), `none yet — create plans/ with: ${initCmd('plans')}`);
  assert.strictEqual(docsBlock(inject({ 'dev/app/src/index.js': 'a product without a kanban folder' })), `none yet — create plans/ with: ${initCmd('plans')}`);
});

test('documents: plans/ alone is counted, and its top-level folders are listed most recently modified first', () => {
  const block = docsBlock(
    inject(
      {
        'plans/readme.md': 'x',
        'plans/alpha/a.md': 'x',
        'plans/alpha/deep/b.md': 'x',
        'plans/beta/c.md': '- [ ] open tasks are counted in kanban folders only\n',
        // not documents: dot names, _archive, node_modules
        'plans/.obsidian/d.json': 'x',
        'plans/.gitignore': 'x',
        'plans/_archive/old/e.md': 'x',
        'plans/node_modules/pkg/f.js': 'x',
      },
      // beta itself is the oldest folder, but a document in it was changed last
      (root) => age(root, { 'plans/alpha/deep/b.md': 5, 'plans/alpha/deep': 5, 'plans/alpha/a.md': 5, 'plans/alpha': 5, 'plans/beta/c.md': 1, 'plans/beta': 9 }),
    ),
  );
  assert.strictEqual(block, `plans/ — 4 files in 3 folders${notRepo('plans')}\n  beta/ (1)\n  alpha/ (2)`);
});

test('documents: every product kanban is listed in name order with its open tasks', () => {
  const block = docsBlock(
    inject({
      'dev/zeta/kanban/todo.md': 'nothing open\n- [x] done\n',
      'dev/app/kanban/board.md': '# Board\n- [ ] one\n- [x] done\n  - [ ] nested\n- [ ]\n```\n- [ ] an example inside a code block\n```\n',
      'dev/app/kanban/sprint/next.md': '- [ ] two\r\n- [X] done\r\n',
      'dev/app/kanban/notes.txt': '- [ ] not a Markdown file\n',
      'dev/app/kanban/_archive/old.md': '- [ ] archived\n',
      'dev/lib/src/index.js': 'a product without a kanban folder',
    }),
  );
  assert.strictEqual(
    block,
    `dev/app/kanban/ — 3 files in 1 folders, open tasks: 3${notRepo('dev/app/kanban')}\n  sprint/ (1)\n` +
      `dev/zeta/kanban/ — 1 files in 0 folders, open tasks: 0${notRepo('dev/zeta/kanban')}`,
  );
});

test('documents: drafts in plans/_inbox are counted, and _inbox is not listed as a folder', () => {
  const block = docsBlock(inject({ 'plans/_inbox/draft-1.md': 'x', 'plans/_inbox/sub/draft-2.md': 'x', 'plans/_inbox/.gitkeep': '', 'plans/topic/a.md': 'x' }));
  assert.strictEqual(block, `plans/ — 3 files in 3 folders, drafts in _inbox: 2${notRepo('plans')}\n  topic/ (1)`);
});

test('documents: a folder that is not a repository yet names the command that makes it one', () => {
  const ctx = inject({ 'plans/a.md': 'x', 'dev/app/kanban/b.md': '- [ ] task\n', 'tasks/2026-09/29.md': report('x', 'y'), 'tmp/left.txt': 'x' });
  assert.strictEqual(
    docsBlock(ctx),
    `plans/ — 1 files in 0 folders, not a repository yet — run: node "${lastRoot()}/.claude/scripts/docs-repo.mjs" init plans\n` +
      `dev/app/kanban/ — 1 files in 0 folders, open tasks: 1, not a repository yet — run: node "${lastRoot()}/.claude/scripts/docs-repo.mjs" init dev/app/kanban`,
  );
  const at = (label) => ctx.indexOf(`=== ${label} ===`);
  assert.ok(at('LATEST SESSION REPORT') < at('DOCUMENTS') && at('DOCUMENTS') < at('TMP LEFTOVERS'), 'DOCUMENTS sits between the report and the leftovers');
});

test('documents: a repository reports its unsaved changes, and nothing when it is clean', { skip: !HAS_GIT && 'git is not installed' }, () => {
  const dirty = docsBlock(inject({ 'plans/a.md': 'x', 'plans/topic/b.md': 'x' }, (root) => gitInit(path.join(root, 'plans'))));
  assert.strictEqual(dirty, 'plans/ — 2 files in 1 folders, unsaved changes: 2\n  topic/ (1)');
  const clean = docsBlock(inject({}, (root) => gitInit(path.join(root, 'plans'))));
  assert.strictEqual(clean, 'plans/ — 0 files in 0 folders');
});

test('documents: when git cannot read the repository the count reads "?"', () => {
  const block = docsBlock(inject({ 'plans/.git': 'not a repository\n', 'plans/a.md': 'x' }));
  assert.strictEqual(block, 'plans/ — 1 files in 0 folders, unsaved changes: ?');
});

test('documents: a link is never followed, neither inside a document folder nor in place of one', () => {
  const block = docsBlock(
    inject({ 'plans/topic/a.md': 'x', 'outside/one.md': '- [ ] task\n', 'outside/two.md': 'x', 'dev/app/readme.md': 'x' }, (root) => {
      fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'plans', 'linked'), 'junction');
      fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'dev', 'app', 'kanban'), 'junction');
    }),
  );
  assert.strictEqual(block, `plans/ — 1 files in 1 folders${notRepo('plans')}\n  topic/ (1)`);
});

test('documents: counting stops after 2,000 files and says so', () => {
  const files = { 'plans/small/a.md': 'x' };
  for (let i = 0; i < 2001; i++) files[`plans/big/${i}.md`] = '';
  // small is the older folder, so the walk reaches the limit inside big before it gets there
  const block = docsBlock(inject(files, (root) => age(root, { 'plans/small/a.md': 3, 'plans/small': 3 })));
  assert.strictEqual(block, `plans/ — 2000+ files in 2+ folders${notRepo('plans')}\n  big/ (2000+)\n  small/ (0+)`);
});

test('documents: folder rows that do not fit are cut and counted, and every folder keeps its header and its first rows', () => {
  const files = {};
  for (let i = 0; i < 80; i++) files[`plans/topic-${String(i).padStart(2, '0')}-${'x'.repeat(30)}/doc.md`] = 'x';
  for (const name of ['now', 'next', 'n'.repeat(100)]) files[`dev/app/kanban/${name}/list.md`] = '- [ ] task\n';
  const block = docsBlock(inject(files));
  assert.ok(block.length <= BUDGETS.DOCUMENTS - '\n=== DOCUMENTS ===\n'.length, `${block.length}`);
  assert.doesNotMatch(block, /\[trimmed\]/);
  const lines = block.split('\n');
  assert.strictEqual(lines[0], `plans/ — 80 files in 80 folders${notRepo('plans')}`);
  const kanbanAt = lines.indexOf(`dev/app/kanban/ — 3 files in 3 folders, open tasks: 3${notRepo('dev/app/kanban')}`);
  assert.ok(kanbanAt > 0, block);
  assert.deepStrictEqual(lines.slice(kanbanAt + 1).sort(), ['  next/ (1)', `  ${'n'.repeat(39)}…/ (1)`, '  now/ (1)']);
  const planRows = lines.slice(1, kanbanAt - 1);
  assert.ok(planRows.length >= 15 && planRows.length < 80, `${planRows.length} rows`);
  assert.ok(planRows.every((l) => /^ {2}topic-\d\d-x{30}\/ \(1\)$/.test(l)), block);
  assert.strictEqual(lines[kanbanAt - 1], `  … ${80 - planRows.length} more`);
});

const envBlock = (ctx) => ctx.split('=== ENV COPY ===\n')[1].split('\n\n=== ')[0];

test('env copy OFF: one line, no copy command', () => {
  const block = envBlock(inject({}));
  assert.strictEqual(block, 'ENV COPY: OFF — never copy .env into worktrees (only the owner can allow it, by typing /env-copy on).');
});

test('env copy ON: one line with the absolute copy command', () => {
  const block = envBlock(inject({ '.claude/env-copy.json': '{"enabled":true}' }));
  const script = path.join(roots[roots.length - 1], '.claude', 'scripts', 'env-copy.mjs').split(path.sep).join('/');
  assert.ok(block.startsWith('ENV COPY: ON'), block);
  assert.ok(block.includes(`\`node "${script}" copy <product> <worktree>\``), block);
  assert.ok(!block.includes('\n'), 'must stay one line');
});

const autoBlock = (ctx) => ctx.split('=== AUTO MERGE ===\n')[1].split('\n\n=== ')[0];

test('auto-merge OFF: one line saying the owner merges every PR, no merge command', () => {
  const ctx = inject({});
  assert.strictEqual(autoBlock(ctx), 'AUTO MERGE: OFF — the owner merges every PR');
  assert.ok(ctx.indexOf('=== ENV COPY ===') < ctx.indexOf('=== AUTO MERGE ===') && ctx.indexOf('=== AUTO MERGE ===') < ctx.indexOf('=== TODO ==='));
});

test('auto-merge ON: one line with the CI rule, the absolute merge command and the limits', () => {
  const block = autoBlock(inject({ '.claude/auto-merge.json': '{"enabled":true}' }));
  const script = path.join(roots[roots.length - 1], '.claude', 'scripts', 'auto-merge.mjs').split(path.sep).join('/');
  assert.strictEqual(
    block,
    'AUTO MERGE: ON — a dev/<product> PR may be merged only when CI checks exist on its head commit and all passed, ' +
      `via \`node "${script}" merge <product> <PR#> <head-sha>\` (steps: .claude/commands/auto-merge.md); never gh pr merge; workspace PRs stay with the owner`,
  );
  assert.ok(!block.includes('\n'), 'must stay one line');
});

test('auto-merge file malformed or deeply nested: OFF with the reason, not a crash', () => {
  for (const text of ['{"enabled":"yes"}', `{"enabled":${'['.repeat(10000)}${']'.repeat(10000)}}`]) {
    const block = autoBlock(inject({ '.claude/auto-merge.json': text }));
    assert.match(block, /^AUTO MERGE: OFF \(.*must be exactly \{ "enabled": true \} \(got enabled is (string|object)\)\) — the owner merges every PR$/);
  }
});

test('the auto-merge part leaves the env copy text unchanged, whichever state it is in', () => {
  const on = { '.claude/env-copy.json': '{"enabled":true}' };
  const a = inject(on);
  const b = inject({ ...on, '.claude/auto-merge.json': '{"enabled":true}' });
  const strip = (s, root) => s.split(root.split(path.sep).join('/')).join('<ROOT>');
  const [ra, rb] = roots.slice(-2);
  assert.strictEqual(strip(envBlock(a), ra), strip(envBlock(b), rb));
  assert.strictEqual(envBlock(inject({})), envBlock(inject({ '.claude/auto-merge.json': '{"enabled":true}' })));
});

test('env copy file malformed or deeply nested: OFF with the reason, not a crash', () => {
  for (const text of ['{"enabled":"yes"}', `{"enabled":${'['.repeat(10000)}${']'.repeat(10000)}}`]) {
    const block = envBlock(inject({ '.claude/env-copy.json': text }));
    assert.match(block, /^ENV COPY: OFF \(.*must be exactly \{ "enabled": true \} \(got enabled is (string|object)\)\) — never copy/);
  }
});
