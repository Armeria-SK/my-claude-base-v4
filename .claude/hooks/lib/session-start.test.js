// node --test .claude/hooks/lib/session-start.test.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'session-start.js');

// Fixtures live under <repo root>/tmp/test-session-start-<pid>-<n>/ (never the OS temp directory).
const REPO = path.resolve(__dirname, '..', '..', '..');
const TMP = path.join(REPO, 'tmp');
const roots = [];
let counter = 0;
function newRoot() {
  const root = path.join(TMP, `test-session-start-${process.pid}-${counter++}`);
  fs.mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}
after(() => {
  roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true }));
  try {
    fs.rmdirSync(TMP); // only when it is empty
  } catch {
    /* not empty or already gone */
  }
});

// `prepare(root)` runs after the files are written and before the hook: file times, git init, links.
function inject(files, prepare) {
  const root = newRoot();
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

const ROOT_LINE_MAX = 160;
const ENV_LABEL = '\n\n=== ENV COPY ===\n';
const ENV_MAX = 500;
const AUTO_LABEL = '\n\n=== AUTO MERGE ===\n';
const AUTO_MAX = 400;
const ENV_SHARE = ROOT_LINE_MAX + ENV_LABEL.length + ENV_MAX; // the head block before the auto-merge part; that part must not eat into it
const BUDGETS = { HEAD: ENV_SHARE + AUTO_LABEL.length + AUTO_MAX, 'IN PROGRESS': 2500, DOCUMENTS: 2500, 'TMP LEFTOVERS': 500 };
const TOTAL_MAX = Object.values(BUDGETS).reduce((a, n) => a + n, 0) + Object.keys(BUDGETS).length - 1; // 6,600 + the 3 joining newlines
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
  const base = newRoot();
  const root = path.join(base, ...Array.from({ length: 14 }, () => big('深い😀', 20)));
  assert.ok(root.length > 1000, 'the root path alone must overflow every part of the head');
  const files = {
    '.claude/env-copy.json': '{"enabled":true}',
    '.claude/auto-merge.json': '{"enabled":true}',
    'dev/😀製品/docs/.git': 'x',
    'dev/😀製品/docs/board.md': big('- [ ] 😀作業\n  - 途中: 😀' + big('メモ', 100) + '\n', 50),
  };
  for (const n of 'abcdefgh') files[`dev/${big('😀製品', 20)}${n}/docs/.git`] = 'x';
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
  assert.strictEqual(TOTAL_MAX, 6603);
  assert.ok(ctx.length <= TOTAL_MAX && ctx.length < 10000, `total ${ctx.length}`);
  assert.doesNotMatch(ctx, LONE_SURROGATE);
  assert.match(ctx, /^=== CONTEXT: harness root \S+… ===\n\n=== ENV COPY ===\nENV COPY: ON/);
  assert.match(ctx, /=== AUTO MERGE ===\nAUTO MERGE: ON/);
  assert.match(ctx, /=== DOCUMENTS ===\nplans\/ — 30 files in 30 folders, open tasks: 0, not a repository yet — run: node "/);
  const envAt = ctx.indexOf(ENV_LABEL);
  assert.ok(envAt <= ROOT_LINE_MAX && envAt > ROOT_LINE_MAX - 3, `root line: ${envAt}`);
  const autoAt = ctx.indexOf(AUTO_LABEL);
  assert.ok(autoAt <= ENV_SHARE, `root line + env copy part: ${autoAt} > ${ENV_SHARE}`);
  assert.ok(autoAt > ENV_SHARE - 5, 'the root line and the env copy line must each still be given their whole share');
  const autoLen = sizes.HEAD - autoAt - AUTO_LABEL.length;
  assert.ok(autoLen <= AUTO_MAX && autoLen > AUTO_MAX - 3, `auto-merge line: ${autoLen}`);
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
  const root = newRoot();
  fs.mkdirSync(path.join(root, '.claude'));
  fs.mkdirSync(path.join(root, 'tmp'));
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: root }), env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8' });
  assert.doesNotMatch(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /TMP LEFTOVERS/);
});

const lastRoot = () => roots[roots.length - 1].split(path.sep).join('/');

test('the first line names the harness root as an absolute path with forward slashes', () => {
  const ctx = inject({});
  assert.ok(ctx.startsWith(`=== CONTEXT: harness root ${lastRoot()} ===\n\n=== ENV COPY ===\n`), ctx.slice(0, 200));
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
  assert.strictEqual(docsBlock(inject({ 'dev/app/src/index.js': 'a product without a docs folder' })), `none yet — create plans/ with: ${initCmd('plans')}`);
});

test('documents: plans/ alone is counted, and its top-level folders are listed most recently modified first', () => {
  const block = docsBlock(
    inject(
      {
        'plans/readme.md': 'x',
        'plans/alpha/a.md': 'x',
        'plans/alpha/deep/b.md': 'x',
        'plans/beta/c.md': '- [ ] open tasks are counted in plans too\n',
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
  assert.strictEqual(block, `plans/ — 4 files in 3 folders, open tasks: 1${notRepo('plans')}\n  beta/ (1)\n  alpha/ (2)`);
});

test('documents: every product docs is listed in name order with its open tasks', () => {
  const block = docsBlock(
    inject({
      'dev/zeta/docs/.git': 'x',
      'dev/app/docs/.git': 'x',
      'dev/zeta/docs/todo.md': 'nothing open\n- [x] done\n',
      'dev/app/docs/board.md': '# Board\n- [ ] one\n- [x] done\n  - [ ] nested\n- [ ]\n```\n- [ ] an example inside a code block\n```\n',
      'dev/app/docs/sprint/next.md': '- [ ] two\r\n- [X] done\r\n',
      'dev/app/docs/notes.txt': '- [ ] not a Markdown file\n',
      'dev/app/docs/_archive/old.md': '- [ ] archived\n',
      'dev/lib/src/index.js': 'a product without a docs folder',
    }),
  );
  assert.strictEqual(
    block,
    'dev/app/docs/ — 3 files in 1 folders, open tasks: 3, unsaved changes: ?\n  sprint/ (1)\n' +
      'dev/zeta/docs/ — 1 files in 0 folders, open tasks: 0, unsaved changes: ?',
  );
});

test('documents: a product docs/ that is not its own local repo is skipped, with no init suggestion', () => {
  const ctx = inject({ 'plans/a.md': 'x', 'dev/site/docs/index.md': '- [ ] checklist\n  - 途中: PRODUCT\n' });
  assert.strictEqual(docsBlock(ctx), `plans/ — 1 files in 0 folders, open tasks: 0${notRepo('plans')}`);
  assert.doesNotMatch(ctx, /dev\/site|PRODUCT/);
  assert.strictEqual(docsBlock(inject({ 'dev/site/docs/index.md': 'x' })), `none yet — create plans/ with: ${initCmd('plans')}`);
});

test('documents: drafts in plans/_inbox are counted, and _inbox is not listed as a folder', () => {
  const block = docsBlock(inject({ 'plans/_inbox/draft-1.md': 'x', 'plans/_inbox/sub/draft-2.md': 'x', 'plans/_inbox/.gitkeep': '', 'plans/topic/a.md': 'x' }));
  assert.strictEqual(block, `plans/ — 3 files in 3 folders, open tasks: 0, drafts in _inbox: 2${notRepo('plans')}\n  topic/ (1)`);
});

test('documents: a folder that is not a repository yet names the command that makes it one', () => {
  const ctx = inject({ 'plans/a.md': 'x', 'tmp/left.txt': 'x' });
  assert.strictEqual(docsBlock(ctx), `plans/ — 1 files in 0 folders, open tasks: 0${notRepo('plans')}`);
  const at = (label) => ctx.indexOf(`=== ${label} ===`);
  assert.ok(at('IN PROGRESS') < at('DOCUMENTS') && at('DOCUMENTS') < at('TMP LEFTOVERS'), 'DOCUMENTS sits between IN PROGRESS and the leftovers');
});

test('documents: a repository reports its unsaved changes, and nothing when it is clean', { skip: !HAS_GIT && 'git is not installed' }, () => {
  const dirty = docsBlock(inject({ 'plans/a.md': 'x', 'plans/topic/b.md': 'x' }, (root) => gitInit(path.join(root, 'plans'))));
  assert.strictEqual(dirty, 'plans/ — 2 files in 1 folders, open tasks: 0, unsaved changes: 2\n  topic/ (1)');
  const clean = docsBlock(inject({}, (root) => gitInit(path.join(root, 'plans'))));
  assert.strictEqual(clean, 'plans/ — 0 files in 0 folders, open tasks: 0');
});

test('documents: when git cannot read the repository the count reads "?"', () => {
  const block = docsBlock(inject({ 'plans/.git': 'not a repository\n', 'plans/a.md': 'x' }));
  assert.strictEqual(block, 'plans/ — 1 files in 0 folders, open tasks: 0, unsaved changes: ?');
});

test('documents: a link is never followed, neither inside a document folder nor in place of one', () => {
  const block = docsBlock(
    inject({ 'plans/topic/a.md': 'x', 'outside/one.md': '- [ ] task\n', 'outside/two.md': 'x', 'dev/app/readme.md': 'x' }, (root) => {
      fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'plans', 'linked'), 'junction');
      fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'dev', 'app', 'docs'), 'junction');
    }),
  );
  assert.strictEqual(block, `plans/ — 1 files in 1 folders, open tasks: 0${notRepo('plans')}\n  topic/ (1)`);
});

test('documents: counting stops after 2,000 files and says so', () => {
  const files = { 'plans/small/a.md': 'x' };
  for (let i = 0; i < 2001; i++) files[`plans/big/${i}.md`] = '';
  // small is the older folder, so the walk reaches the limit inside big before it gets there
  const block = docsBlock(inject(files, (root) => age(root, { 'plans/small/a.md': 3, 'plans/small': 3 })));
  assert.strictEqual(block, `plans/ — 2000+ files in 2+ folders, open tasks: 0+${notRepo('plans')}\n  big/ (2000+)\n  small/ (0+)`);
});

test('documents: folder rows that do not fit are cut and counted, and every folder keeps its header and its first rows', () => {
  const files = {};
  for (let i = 0; i < 80; i++) files[`plans/topic-${String(i).padStart(2, '0')}-${'x'.repeat(30)}/doc.md`] = 'x';
  files['dev/app/docs/.git'] = 'x';
  for (const name of ['now', 'next', 'n'.repeat(100)]) files[`dev/app/docs/${name}/list.md`] = '- [ ] task\n';
  const block = docsBlock(inject(files));
  assert.ok(block.length <= BUDGETS.DOCUMENTS - '\n=== DOCUMENTS ===\n'.length, `${block.length}`);
  assert.doesNotMatch(block, /\[trimmed\]/);
  const lines = block.split('\n');
  assert.strictEqual(lines[0], `plans/ — 80 files in 80 folders, open tasks: 0${notRepo('plans')}`);
  const docsAt = lines.indexOf(`dev/app/docs/ — 3 files in 3 folders, open tasks: 3, unsaved changes: ?`);
  assert.ok(docsAt > 0, block);
  assert.deepStrictEqual(lines.slice(docsAt + 1).sort(), ['  next/ (1)', `  ${'n'.repeat(39)}…/ (1)`, '  now/ (1)']);
  const planRows = lines.slice(1, docsAt - 1);
  assert.ok(planRows.length >= 15 && planRows.length < 80, `${planRows.length} rows`);
  assert.ok(planRows.every((l) => /^ {2}topic-\d\d-x{30}\/ \(1\)$/.test(l)), block);
  assert.strictEqual(lines[docsAt - 1], `  … ${80 - planRows.length} more`);
});

const progressBlock = (ctx) => ctx.split('=== IN PROGRESS ===\n')[1].split('\n\n=== ')[0];
const NONE = '(nothing in progress)';

test('in progress: a docs task and a plans task with a note are listed with path, line, text and note', () => {
  const ctx = inject({
    'dev/app/docs/.git': 'x',
    'dev/app/docs/board.md': '# Board\n- [ ] カートの合計に送料が入らない — src/cart/total.ts · S · 2026-12-01\n  - 途中: 国内分は実装済み\n',
    'plans/topic/work.md': '- [ ] 計画の見直し\n  * 途中：全角コロンの注記\n',
  });
  const lines = progressBlock(ctx).split('\n').sort();
  assert.deepStrictEqual(lines, [
    '- dev/app/docs/board.md:2 カートの合計に送料が入らない — src/cart/total.ts · S · 2026-12-01 — 途中: 国内分は実装済み',
    '- plans/topic/work.md:1 計画の見直し — 途中: 全角コロンの注記',
  ]);
});

test('in progress: done tasks, tasks without a note and archived or inbox files are not listed', () => {
  const ctx = inject({
    'dev/app/docs/.git': 'x',
    'dev/app/docs/a.md': '- [x] done\n  - 途中: not open\n- [ ] no note\n  - something else\n- [ ] counted\n  - 途中: LISTED\n',
    'dev/app/docs/_archive/old.md': '- [ ] archived\n  - 途中: ARCHIVED\n',
    'plans/_inbox/draft.md': '- [ ] draft\n  - 途中: DRAFT\n',
  });
  assert.strictEqual(progressBlock(ctx), '- dev/app/docs/a.md:5 counted — 途中: LISTED');
});

test('in progress: a note after a blank line, or at the same indentation, is not counted', () => {
  const ctx = inject({
    'plans/a.md': '- [ ] blank between\n\n  - 途中: BLANK\n- [ ] same level\n- 途中: SAME\n  - [ ] nested task\n    - 途中: NESTED-OK\n',
  });
  assert.strictEqual(progressBlock(ctx), '- plans/a.md:6 nested task — 途中: NESTED-OK');
});

test('in progress: the most recently modified file comes first, then by line', () => {
  const ctx = inject(
    {
      'plans/old.md': '- [ ] o1\n  - 途中: x\n',
      'plans/new.md': '- [ ] n1\n  - 途中: x\n- [ ] n2\n  - 途中: y\n',
      'dev/app/docs/.git': 'x',
      'dev/app/docs/mid.md': '- [ ] m1\n  - 途中: x\n',
    },
    (root) => age(root, { 'plans/old.md': 9, 'dev/app/docs/mid.md': 4, 'plans/new.md': 1 }),
  );
  assert.deepStrictEqual(
    progressBlock(ctx).split('\n').map((l) => l.split(' ')[1]),
    ['plans/new.md:1', 'plans/new.md:3', 'dev/app/docs/mid.md:1', 'plans/old.md:1'],
  );
});

test('in progress: long text is clipped to 100 and 160 characters and the block to its budget', () => {
  const one = inject({ 'plans/a.md': `- [ ] ${'あ'.repeat(300)}\n  - 途中: ${'い'.repeat(300)}\n` });
  assert.strictEqual(progressBlock(one), `- plans/a.md:1 ${'あ'.repeat(99)}… — 途中: ${'い'.repeat(159)}…`);
  const files = {};
  for (let i = 0; i < 40; i++) files[`plans/f${i}.md`] = `- [ ] task ${i}\n  - 途中: ${'い'.repeat(150)}\n`;
  const ctx = inject(files);
  const size = ctx.slice(ctx.indexOf('\n=== IN PROGRESS ===\n')).split('\n\n=== ')[0].length;
  assert.ok(size <= BUDGETS['IN PROGRESS'] && size > BUDGETS['IN PROGRESS'] - 10, `${size}`);
  assert.match(progressBlock(ctx), /\[trimmed\]$/);
});

test('in progress: nothing in progress, or no document folder at all, prints the fallback line', () => {
  assert.strictEqual(progressBlock(inject({})), NONE);
  assert.strictEqual(progressBlock(inject({ 'plans/a.md': '- [ ] open but no note\n' })), NONE);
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
  assert.ok(ctx.indexOf('=== ENV COPY ===') < ctx.indexOf('=== AUTO MERGE ===') && ctx.indexOf('=== AUTO MERGE ===') < ctx.indexOf('=== IN PROGRESS ==='));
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
