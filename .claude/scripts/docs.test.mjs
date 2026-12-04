// Tests for docs.mjs. Run from the workspace root:
//   node --test ".claude/scripts/*.test.mjs"
//
// Fixtures are created under <repo root>/tmp/test-docs-<pid>-<counter>/ and are
// removed in after() (and once more on process exit), even when a test fails.

import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SCOPE,
  MAX_BOARD_BYTES,
  SCOPES,
  buildModel,
  defaultRoot,
  fitBoard,
  formatSelection,
  listProducts,
  parseTasks,
  renderHtml,
  scan,
} from './docs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(HERE, 'docs.mjs');
const TMP_DIR = path.join(REPO_ROOT, 'tmp');

// Special characters are built from code points so the source stays plain.
const EM = String.fromCharCode(0x2014); // em dash
const DOT = String.fromCharCode(0x00b7); // middle dot
const LS = String.fromCharCode(0x2028); // line separator
const PS = String.fromCharCode(0x2029); // paragraph separator
const ELLIPSIS = String.fromCharCode(0x2026);

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const tmpExisted = fs.existsSync(TMP_DIR);
const createdRoots = [];
const createdLinks = [];
let counter = 0;

// A product's docs/ counts only when it has its own .git (as docs-repo.mjs init makes it); `plain`
// leaves that marker out, like a product's own documentation folder.
function makeRoot(tree = {}, plain = false) {
  counter += 1;
  const dir = path.join(TMP_DIR, `test-docs-${process.pid}-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  createdRoots.push(dir);
  for (const [rel, content] of Object.entries(tree)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  for (const rel of plain ? [] : Object.keys(tree)) {
    const m = /^(dev\/[^/]+\/docs)\//.exec(rel);
    const marker = m && path.join(dir, ...m[1].split('/'), '.git');
    if (m && !fs.existsSync(marker)) fs.writeFileSync(marker, 'gitdir: x\n');
  }
  return dir;
}

/** Creates a directory link (a junction on Windows). Returns false when not permitted. */
function makeDirLink(target, linkPath) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(target, linkPath, 'junction');
    createdLinks.push(linkPath);
    return true;
  } catch {
    return false;
  }
}

function cleanup() {
  // Links first, so a recursive delete can never walk through one.
  for (const link of createdLinks.splice(0)) {
    try {
      fs.unlinkSync(link);
    } catch {
      try {
        fs.rmdirSync(link);
      } catch {
        // already gone
      }
    }
  }
  for (const dir of createdRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (!tmpExisted) {
    try {
      fs.rmdirSync(TMP_DIR); // only succeeds when empty
    } catch {
      // other content lives there; leave it
    }
  }
}

after(cleanup);
process.on('exit', cleanup);

function runCli(args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function sha1Prefix(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 8);
}

function dataBlock(html) {
  const open = '<script id="docs-data" type="application/json">';
  const start = html.indexOf(open);
  assert.notEqual(start, -1, 'data element is present');
  const end = html.indexOf('</script>', start);
  return html.slice(start + open.length, end);
}

function inlineScript(html) {
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m, 'inline script is present');
  return m[1];
}

function allTasks(model) {
  return model.products.flatMap((p) => p.files.flatMap((f) => f.tasks));
}

/** A model with `count` tasks, without touching the disk. */
function syntheticModel({ count, titleLength = 20, detailLength = 0, perFile = 100 }) {
  const files = [];
  for (let i = 0; i < count; i++) {
    if (i % perFile === 0) files.push({ path: `dev/big/docs/f${files.length}.md`, open: 0, done: 0, tasks: [] });
    const file = files[files.length - 1];
    file.tasks.push({
      id: i.toString(16).padStart(8, '0'),
      line: i + 1,
      depth: 0,
      headings: [],
      title: `T${i} `.padEnd(titleLength, 'x'),
      files: '',
      size: '',
      date: '',
      extra: '',
      detail: 'd'.repeat(detailLength),
    });
    file.open += 1;
  }
  return {
    generatedAt: '2026-12-04T14:10:00.000Z',
    root: '/workspace',
    products: [{ name: 'big', files }],
    totals: { open: count, done: 0, files: files.length, products: 1 },
    truncated: { details: false, titles: false },
  };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

describe('progress note', () => {
  const parse = (lines) => parseTasks(lines.join('\n')).tasks;

  test('is read from the line beneath, with or without a bullet, either colon', () => {
    const tasks = parse([
      '- [ ] bullet',
      '  - 途中: 国内分は実装済み',
      '- [ ] star',
      '  * 途中：全角のコロン',
      '- [ ] plain',
      '    途中:   字下げだけ  ',
      '- [ ] none',
      '  just detail',
    ]);
    assert.deepEqual(
      tasks.map((t) => t.progress),
      ['国内分は実装済み', '全角のコロン', '字下げだけ', ''],
    );
    assert.equal(tasks[0].detail, '', 'the note line is not repeated in the detail');
    assert.equal(tasks[3].detail, 'just detail');
  });

  test('is found after other detail lines, and the other detail stays', () => {
    const [task] = parse(['- [ ] t', '  some detail', '  - 途中: next', '  more detail']);
    assert.equal(task.progress, 'next');
    assert.equal(task.detail, 'some detail\nmore detail');
  });

  test('is not attached after a blank line or at equal or lesser indentation', () => {
    const tasks = parse([
      '- [ ] blank before',
      '',
      '  - 途中: after a blank',
      '- [ ] equal',
      '- 途中: same level',
      '  - [ ] nested equal',
      '  - 途中: same level as the nested task',
      '- [ ] heading',
      '## H',
      '  - 途中: after a heading',
      '- [ ] no text',
      '  - 途中:',
    ]);
    assert.deepEqual(
      tasks.map((t) => [t.text, t.progress]),
      [
        ['blank before', ''],
        ['equal', ''],
        ['nested equal', ''],
        ['heading', ''],
        ['no text', ''],
      ],
    );
  });

  test('a note under a child task belongs to the child only', () => {
    const tasks = parse(['- [ ] parent', '  - [ ] child', '    - 途中: child note']);
    assert.deepEqual(
      tasks.map((t) => [t.text, t.progress]),
      [
        ['parent', ''],
        ['child', 'child note'],
      ],
    );
  });
});

describe('parseTasks', () => {
  test('importing the module does not run the CLI', () => {
    assert.equal(process.exitCode ?? 0, 0);
    assert.equal(defaultRoot(), REPO_ROOT);
  });

  test('collects open tasks and counts done ones, for every bullet style', () => {
    const md = [
      '- [ ] dash open',
      '* [ ] star open',
      '+ [ ] plus open',
      '1. [ ] ordered dot',
      '2) [ ] ordered paren',
      '- [x] done lower',
      '* [X] done upper',
      '3. [x] done ordered',
    ].join('\n');
    const result = parseTasks(md);
    assert.deepEqual(
      result.tasks.map((t) => t.text),
      ['dash open', 'star open', 'plus open', 'ordered dot', 'ordered paren'],
    );
    assert.deepEqual(
      result.tasks.map((t) => t.line),
      [1, 2, 3, 4, 5],
    );
    assert.equal(result.open, 5);
    assert.equal(result.done, 3);
  });

  test('ignores lines that only look like tasks', () => {
    const md = [
      '- [] no space inside the box',
      '- [ ]no space after the box',
      '-[ ] no space after the bullet',
      '- [ ]',
      '- [ ]    ',
      '[ ] no bullet',
      '- [y] another letter',
      '- plain item',
      'text - [ ] in the middle',
    ].join('\n');
    const result = parseTasks(md);
    assert.deepEqual(result.tasks, []);
    assert.equal(result.open, 0);
    assert.equal(result.done, 0);
  });

  test('returns nothing for empty input', () => {
    assert.deepEqual(parseTasks(''), { tasks: [], open: 0, done: 0 });
    assert.deepEqual(parseTasks(undefined), { tasks: [], open: 0, done: 0 });
  });

  test('records nesting depth as indent width, a tab counting as 4', () => {
    const md = ['- [ ] a', '  - [ ] b', '    - [ ] c', '\t- [ ] tab', ' \t- [ ] mixed', '   1. [ ] ordered'].join('\n');
    const result = parseTasks(md);
    assert.deepEqual(
      result.tasks.map((t) => [t.text, t.depth]),
      [
        ['a', 0],
        ['b', 2],
        ['c', 4],
        ['tab', 4],
        ['mixed', 5],
        ['ordered', 3],
      ],
    );
  });

  test('accepts CRLF and a leading BOM', () => {
    const md = String.fromCharCode(0xfeff) + '# H\r\n- [ ] a\r\n  detail line\r\n- [x] b\r\n- [ ] c\r\n';
    const result = parseTasks(md);
    assert.deepEqual(
      result.tasks.map((t) => [t.text, t.line, t.detail]),
      [
        ['a', 2, 'detail line'],
        ['c', 5, ''],
      ],
    );
    assert.deepEqual(result.tasks[0].headings, ['H']);
    assert.equal(result.done, 1);
  });

  test('ignores everything inside backtick and tilde fences', () => {
    const md = [
      '- [ ] real one',
      '```js',
      '- [ ] inside backticks',
      '# not a heading',
      '- [x] done inside backticks',
      '```',
      '~~~',
      '- [ ] inside tildes',
      '```',
      '- [ ] still inside tildes: a backtick line does not close a tilde fence',
      '~~~',
      '- [ ] real two',
      '````text',
      '```',
      '- [ ] inside a four-backtick fence',
      '````',
      '   ~~~ info',
      '- [ ] inside an indented tilde fence',
      '   ~~~',
      '- [ ] real three',
      '```inline``` is not a fence',
      '- [ ] real four',
    ].join('\n');
    const result = parseTasks(md);
    assert.deepEqual(
      result.tasks.map((t) => t.text),
      ['real one', 'real two', 'real three', 'real four'],
    );
    assert.equal(result.done, 0);
    assert.deepEqual(result.tasks[3].headings, [], 'a heading inside a fence is not tracked');
  });

  test('treats an unclosed fence as running to the end', () => {
    const result = parseTasks(['- [ ] before', '```', '- [ ] after'].join('\n'));
    assert.deepEqual(
      result.tasks.map((t) => t.text),
      ['before'],
    );
  });

  test('tracks the heading breadcrumb, including going back up a level', () => {
    const md = [
      '- [ ] top',
      '# A',
      '- [ ] in a',
      '## B',
      '- [ ] in b',
      '### C ###',
      '- [ ] in c',
      '## D',
      '- [ ] in d',
      '# E',
      '- [ ] in e',
      '#not-a-heading',
      '- [ ] still e',
      '### G',
      '- [ ] skipped a level',
      '## H',
      '- [ ] back to two',
      '####### seven hashes is not a heading',
      '- [ ] still h',
    ].join('\n');
    const result = parseTasks(md);
    assert.deepEqual(
      result.tasks.map((t) => [t.text, t.headings]),
      [
        ['top', []],
        ['in a', ['A']],
        ['in b', ['A', 'B']],
        ['in c', ['A', 'B', 'C']],
        ['in d', ['A', 'D']],
        ['in e', ['E']],
        ['still e', ['E']],
        ['skipped a level', ['E', 'G']],
        ['back to two', ['E', 'H']],
        ['still h', ['E', 'H']],
      ],
    );
  });

  test('captures detail and stops where it should', () => {
    const md = [
      '- [ ] task one', // 1
      '  first detail line',
      '  second detail line',
      '',
      '  after a blank, still indented',
      '- [ ] task two', // 6
      '  - [ ] child of two',
      '    child detail',
      '  tail of two',
      '- [ ] task three', // 10
      '  detail three',
      '',
      'not indented',
      '- [ ] task four', // 14
      '  detail four',
      '## Heading',
      '- [ ] task five', // 17
      '  five detail',
      '  - plain sub item',
      '- plain item on the same level',
      '  not a detail of five',
      '- [ ] task six', // 22
      '',
      '',
      '    after two blanks',
      '- [ ] task seven', // 26
      'lazy continuation is not detail',
      '  nor is this',
      '- [ ] task eight', // 29
      '  eight detail',
      '',
    ].join('\n');
    const byText = Object.fromEntries(parseTasks(md).tasks.map((t) => [t.text, t]));
    assert.equal(
      byText['task one'].detail,
      'first detail line\nsecond detail line\n\nafter a blank, still indented',
    );
    // Nested task lines are left out; other deeper lines belong to the parent too.
    assert.equal(byText['task two'].detail, 'child detail\ntail of two');
    assert.equal(byText['child of two'].detail, 'child detail');
    assert.equal(byText['child of two'].depth, 2);
    assert.equal(byText['task three'].detail, 'detail three', 'a blank line followed by a non-indented line ends it');
    assert.equal(byText['task four'].detail, 'detail four', 'a heading ends it');
    assert.equal(byText['task five'].detail, 'five detail\n- plain sub item', 'a list item on the same level ends it');
    assert.equal(byText['task six'].detail, 'after two blanks');
    assert.equal(byText['task seven'].detail, '');
    assert.equal(byText['task eight'].detail, 'eight detail', 'trailing blank lines are trimmed');
    assert.equal(byText['task five'].line, 17);
    assert.equal(byText['task eight'].line, 29);
  });

  test('keeps the relative indentation of detail lines and fenced code', () => {
    const md = ['- [ ] with code', '    intro', '    ```', '    - [ ] not a task', '      indented more', '    ```'].join('\n');
    const result = parseTasks(md);
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].detail, 'intro\n```\n- [ ] not a task\n  indented more\n```');
  });

  test('cuts detail to 600 characters', () => {
    const long = ['- [ ] long'];
    for (let i = 0; i < 40; i++) long.push('  ' + String(i).padStart(2, '0') + ' ' + 'x'.repeat(47));
    const result = parseTasks(long.join('\n'));
    assert.equal(result.tasks[0].detail.length, 600);
    assert.ok(result.tasks[0].detail.startsWith('00 xxx'));

    const short = parseTasks(['- [ ] short', '  ' + 'y'.repeat(600)].join('\n'));
    assert.equal(short.tasks[0].detail, 'y'.repeat(600));
  });

  test('reads the backlog metadata pattern', () => {
    const title = 'Browser の欄の Stop でタスクを止めても約 30 秒後にまた動き出す';
    const files = '`src/web/server.ts, src/tasks/*`';
    const extra = '元 L762 【2026-11-27 担当の調べ】';
    const line = `- [ ] ${title} ${EM} ${files} ${DOT} M ${DOT} 2026-11-20 ${DOT} ${extra}`;
    const [task] = parseTasks(line).tasks;
    assert.equal(task.text, line.slice('- [ ] '.length));
    assert.equal(task.title, title);
    assert.equal(task.files, files);
    assert.equal(task.size, 'M');
    assert.equal(task.date, '2026-11-20');
    assert.equal(task.extra, extra);
  });

  test('uses the last em dash before the size as the separator', () => {
    const [task] = parseTasks(`- [ ] A ${EM} B ${EM} \`x.ts\` ${DOT} S ${DOT} 2026-01-02`).tasks;
    assert.equal(task.title, `A ${EM} B`);
    assert.equal(task.files, '`x.ts`');
    assert.equal(task.size, 'S');
    assert.equal(task.date, '2026-01-02');
    assert.equal(task.extra, '');

    const [large] = parseTasks(`* [ ] T ${EM} a.ts, b.ts ${DOT} L ${DOT} 2025-12-31 ${DOT} one ${DOT} two`).tasks;
    assert.deepEqual(
      [large.title, large.files, large.size, large.date, large.extra],
      ['T', 'a.ts, b.ts', 'L', '2025-12-31', `one ${DOT} two`],
    );
  });

  test('falls back to the whole text when the pattern does not match', () => {
    const texts = [
      `plain ${EM} text without a size`,
      `wrong size ${EM} a.ts ${DOT} X ${DOT} 2026-01-02`,
      `wrong date ${EM} a.ts ${DOT} M ${DOT} 2026-1-2`,
      `hyphen - a.ts ${DOT} M ${DOT} 2026-01-02`,
      `no spaces${EM}a.ts${DOT}M${DOT}2026-01-02`,
      'just a sentence',
    ];
    const result = parseTasks(texts.map((t) => `- [ ] ${t}`).join('\n'));
    assert.equal(result.tasks.length, texts.length);
    result.tasks.forEach((task, i) => {
      assert.equal(task.title, texts[i]);
      assert.deepEqual([task.files, task.size, task.date, task.extra], ['', '', '', '']);
    });
  });
});

// ---------------------------------------------------------------------------
// Scanning and the model
// ---------------------------------------------------------------------------

describe('scan and buildModel', () => {
  const tree = {
    'dev/beta/docs/z.md': '- [ ] beta z\n',
    'dev/beta/docs/a/b.md': '# H\n- [ ] beta a/b\n- [x] done 1\n',
    'dev/beta/docs/a-b.md': '- [ ] beta a-b\n',
    'dev/beta/docs/B.md': '- [ ] beta B\n',
    'dev/beta/docs/UPPER.MD': '- [ ] beta upper\n',
    'dev/beta/docs/done-only.md': '- [x] done 2\n- [x] done 3\n',
    'dev/beta/docs/no-tasks.md': 'just text\n',
    'dev/beta/docs/_archive/old.md': '- [ ] archived\n',
    'dev/beta/docs/.git/x.md': '- [ ] in dot git\n',
    'dev/beta/docs/.obsidian/y.md': '- [ ] in dot dir\n',
    'dev/beta/docs/node_modules/pkg/readme.md': '- [ ] in node_modules\n',
    'dev/beta/docs/notes.txt': '- [ ] in a txt file\n',
    'dev/beta/docs/sub/deep/more.md': '- [ ] beta deep\n',
    'dev/beta/docs/sub/_archive/x.md': '- [ ] nested archive\n',
    'dev/beta/src/readme.md': '- [ ] outside docs\n',
    'dev/alpha/docs/only.md': '- [ ] alpha only\n- [x] done 4\n',
    'dev/nodocs/readme.md': '- [ ] product without docs\n',
    'dev/docs-file/docs': 'a file named docs, not a directory\n',
    'dev/stray.md': '- [ ] directly in dev\n',
  };

  test('finds products and files in code point order and skips what it must', () => {
    const root = makeRoot(tree);
    assert.deepEqual(listProducts(root), ['alpha', 'beta']);
    const scanned = scan(root);
    assert.deepEqual(
      scanned.map((p) => p.name),
      ['alpha', 'beta'],
    );
    assert.deepEqual(
      scanned[1].files.map((f) => f.path),
      [
        'dev/beta/docs/B.md',
        'dev/beta/docs/UPPER.MD',
        'dev/beta/docs/a-b.md',
        'dev/beta/docs/a/b.md',
        'dev/beta/docs/done-only.md',
        'dev/beta/docs/no-tasks.md',
        'dev/beta/docs/sub/deep/more.md',
        'dev/beta/docs/z.md',
      ],
    );
    assert.deepEqual(
      scanned[1].files.map((f) => f.rel),
      ['B.md', 'UPPER.MD', 'a-b.md', 'a/b.md', 'done-only.md', 'no-tasks.md', 'sub/deep/more.md', 'z.md'],
    );
    const texts = scanned.flatMap((p) => p.files.flatMap((f) => f.tasks.map((t) => t.text)));
    assert.deepEqual(texts, ['alpha only', 'beta B', 'beta upper', 'beta a-b', 'beta a/b', 'beta deep', 'beta z']);
    // Same input, same output.
    assert.deepEqual(scan(root), scanned);
  });

  test('a product docs/ without its own .git is skipped silently, and is not a known product', () => {
    const root = makeRoot({ 'dev/site/docs/index.md': '- [ ] product checklist\n', 'dev/app/docs/t.md': '- [ ] real\n' }, true);
    fs.writeFileSync(path.join(root, 'dev', 'app', 'docs', '.git'), 'gitdir: x\n');
    assert.deepEqual(listProducts(root), ['app']);
    assert.deepEqual(scan(root).map((g) => g.name), ['app']);
    assert.throws(() => scan(root, 'site'), /見つかりません/);
  });

  test('collects plans as the first group, skipping _inbox, _archive and dot folders', () => {
    const root = makeRoot({
      ...tree,
      'plans/harness.md': '- [ ] harness task\n  - 途中: half way\n- [x] harness done\n',
      'plans/topic/deep.md': '- [ ] deep plan task\n',
      'plans/_inbox/draft.md': '- [ ] draft task\n',
      'plans/topic/_inbox/keep.md': '- [ ] nested inbox is an ordinary folder\n',
      'plans/_archive/old.md': '- [ ] archived plan\n',
      'plans/.git/x.md': '- [ ] dot\n',
    });
    const scanned = scan(root);
    assert.deepEqual(
      scanned.map((g) => g.name),
      ['plans', 'alpha', 'beta'],
    );
    assert.deepEqual(
      scanned[0].files.map((f) => f.path),
      ['plans/harness.md', 'plans/topic/_inbox/keep.md', 'plans/topic/deep.md'],
    );
    const only = scan(root, 'plans');
    assert.deepEqual(only, [scanned[0]]);
    assert.equal(only[0].files[0].tasks[0].progress, 'half way');
    const model = buildModel(only, { root });
    assert.deepEqual(model.totals, { open: 3, done: 1, files: 3, products: 1 });
    assert.equal(model.products[0].name, 'plans');
    assert.equal(model.products[0].files[0].tasks[0].progress, 'half way');
    assert.deepEqual(scan(makeRoot({ 'readme.md': 'x' }), 'plans'), []);
  });

  test('narrows to one product and rejects unknown or unsafe names', () => {
    const root = makeRoot(tree);
    const only = scan(root, 'alpha');
    assert.deepEqual(
      only.map((p) => p.name),
      ['alpha'],
    );
    assert.deepEqual(
      only[0].files.map((f) => f.path),
      ['dev/alpha/docs/only.md'],
    );
    assert.throws(() => scan(root, 'gamma'), /gamma/);
    assert.throws(() => scan(root, 'nodocs'), /nodocs/);
    assert.throws(() => scan(root, 'docs-file'), /docs-file/);
    for (const bad of ['', '.', '..', '../beta', 'beta/..', 'a/b', 'a\\b', 'beta/', '\\beta', 'be..ta']) {
      assert.throws(() => scan(root, bad), { name: 'DocsError' }, `rejects ${JSON.stringify(bad)}`);
    }
  });

  test('returns no products when there is no dev directory', () => {
    const root = makeRoot({ 'readme.md': '- [ ] not scanned\n' });
    assert.deepEqual(listProducts(root), []);
    assert.deepEqual(scan(root), []);
    assert.throws(() => scan(root, 'alpha'), { name: 'DocsError' });
  });

  test('does not follow symlinks or junctions', (t) => {
    const root = makeRoot({
      'dev/p/docs/real.md': '- [ ] real\n',
      'outside/linked.md': '- [ ] reached through a link\n',
      'elsewhere/docs/x.md': '- [ ] product reached through a link\n',
    });
    const inner = makeDirLink(path.join(root, 'outside'), path.join(root, 'dev', 'p', 'docs', 'link'));
    const product = makeDirLink(path.join(root, 'elsewhere'), path.join(root, 'dev', 'q'));
    if (!inner || !product) {
      t.skip('directory links cannot be created here');
      return;
    }
    assert.ok(fs.existsSync(path.join(root, 'dev', 'p', 'docs', 'link', 'linked.md')), 'the link works');
    assert.deepEqual(listProducts(root), ['p']);
    const texts = scan(root).flatMap((p) => p.files.flatMap((f) => f.tasks.map((task) => task.text)));
    assert.deepEqual(texts, ['real']);
  });

  test('builds the model: shape, totals and files without open tasks', () => {
    const root = makeRoot(tree);
    const generatedAt = '2026-12-04T14:10:00.000Z';
    const model = buildModel(scan(root), { root, generatedAt });
    assert.deepEqual(Object.keys(model), ['generatedAt', 'root', 'products', 'totals', 'truncated']);
    assert.equal(model.generatedAt, generatedAt);
    assert.equal(model.root, root.replace(/\\/g, '/'));
    assert.deepEqual(model.totals, { open: 7, done: 4, files: 7, products: 2 });
    assert.deepEqual(model.truncated, { details: false, titles: false });
    assert.deepEqual(
      model.products.map((p) => [p.name, p.files.map((f) => f.path)]),
      [
        ['alpha', ['dev/alpha/docs/only.md']],
        [
          'beta',
          [
            'dev/beta/docs/B.md',
            'dev/beta/docs/UPPER.MD',
            'dev/beta/docs/a-b.md',
            'dev/beta/docs/a/b.md',
            'dev/beta/docs/sub/deep/more.md',
            'dev/beta/docs/z.md',
          ],
        ],
      ],
    );
    const file = model.products[1].files[3];
    assert.deepEqual(Object.keys(file), ['path', 'open', 'done', 'tasks']);
    assert.equal(file.open, 1);
    assert.equal(file.done, 1);
    assert.deepEqual(file.tasks[0], {
      id: sha1Prefix('beta\na/b.md\nbeta a/b'),
      line: 2,
      depth: 0,
      headings: ['H'],
      title: 'beta a/b',
      files: '',
      size: '',
      date: '',
      extra: '',
      progress: '',
      detail: '',
    });
    // generatedAt defaults to "now" as an ISO string.
    const stamped = buildModel(scan(root), { root });
    assert.ok(!Number.isNaN(Date.parse(stamped.generatedAt)));
  });

  test('gives duplicates the suffixes -2, -3', () => {
    const root = makeRoot({
      'dev/p/docs/sub/dup.md': '- [ ] same\n- [ ] other\n  - [ ] same\n# Later\n- [ ] same\n',
      'dev/p/docs/sub/other.md': '- [ ] same\n',
    });
    const model = buildModel(scan(root), { root });
    const hash = sha1Prefix('p\nsub/dup.md\nsame');
    assert.match(hash, /^[0-9a-f]{8}$/);
    assert.deepEqual(
      model.products[0].files[0].tasks.map((t) => t.id),
      [hash, sha1Prefix('p\nsub/dup.md\nother'), `${hash}-2`, `${hash}-3`],
    );
    assert.equal(model.products[0].files[1].tasks[0].id, sha1Prefix('p\nsub/other.md\nsame'));
    const ids = allTasks(model).map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length);
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

describe('renderHtml and fitBoard', () => {
  const hostileTitle = `x</script><script>alert(1)</script><!-- y & z ${LS}${PS} end`;

  function smallModel() {
    const parsed = parseTasks(
      [
        '# 見出し <b>A</b>',
        `- [ ] ${hostileTitle}`,
        '  detail with </script> and <!-- inside',
        `- [ ] 普通のタスク ${EM} \`src/a.ts\` ${DOT} M ${DOT} 2026-11-20 ${DOT} 元 L1`,
        '- [x] done',
      ].join('\n'),
    );
    const scanned = [
      {
        name: 'beat',
        files: [{ path: 'dev/beat/docs/a.md', rel: 'a.md', open: parsed.open, done: parsed.done, tasks: parsed.tasks }],
      },
    ];
    return buildModel(scanned, { root: REPO_ROOT, generatedAt: '2026-12-04T14:10:00.000Z' });
  }

  test('produces one self-contained document', () => {
    const html = renderHtml(smallModel());
    assert.ok(html.startsWith('<!DOCTYPE html>\n<html lang="ja">\n'));
    assert.ok(html.endsWith('</html>\n'));
    assert.ok(html.includes('<meta charset="utf-8">'));
    assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
    assert.ok(html.includes(`<title>Docs ${EM} 残タスク</title>`));
    assert.ok(!html.includes('\r'), 'LF only');
    assert.notEqual(html.charCodeAt(0), 0xfeff, 'no BOM');
    // Nothing external, no storage, no async clipboard, no innerHTML.
    for (const banned of [
      'http://',
      'https://',
      ' src=',
      ' href=',
      '<link',
      '<img',
      '@import',
      'url(',
      'localStorage',
      'sessionStorage',
      'indexedDB',
      'document.cookie',
      'navigator.clipboard',
      'innerHTML',
      'insertAdjacentHTML',
      'document.write',
    ]) {
      assert.ok(!html.includes(banned), `must not contain ${banned}`);
    }
    assert.ok(html.includes("execCommand('copy')"));
  });

  test('carries the labels the owner reads', () => {
    const html = renderHtml(smallModel());
    for (const label of [
      '残り ',
      ' 件 / 完了 ',
      '件数が多いため、詳細や長い文を省略しています。/docs &lt;製品名&gt; で製品を絞ると全文が出ます。',
      '既定の範囲',
      'すべて選ぶ',
      'すべて外す',
      '続きを表示',
      'たたむ',
      '詳細',
      '範囲',
      'メモ',
      'なし',
      '選択中 ',
      '全体メモ',
      '>コピー</button>',
      'コピーしました。チャットに貼り付けてください。',
      '貼り付ける文面（コピーできないときは、ここを選んで Ctrl+C）',
      'aria-live="polite"',
      'readonly',
      'Ctrl+C を押してください',
    ]) {
      assert.ok(html.includes(label), `contains ${label}`);
    }
    assert.deepEqual(
      SCOPES.map((s) => [s.value, s.label]),
      [
        ['research', '調査のみ（コードは変えない）'],
        ['plan', '計画まで（docs に計画を書く）'],
        ['pr', '実装して PR・CI 合格まで'],
        ['merge', 'マージまで（auto-merge がオンのときだけ。オフなら PR で止まる）'],
      ],
    );
    assert.equal(DEFAULT_SCOPE, 'pr');
    for (const scope of SCOPES) assert.ok(html.includes(scope.label), `contains ${scope.label}`);
  });

  test('embeds the model so that it parses back unchanged', () => {
    const model = smallModel();
    const html = renderHtml(model);
    assert.deepEqual(JSON.parse(dataBlock(html)), model);
    assert.equal(allTasks(model)[0].title, hostileTitle);
  });

  test('the badge shows the note through textContent, escaped in the data', () => {
    const model = smallModel();
    const hostile = 'x</script><b>&amp;</b>';
    allTasks(model)[1].progress = hostile;
    const html = renderHtml(model);
    const data = dataBlock(html);
    assert.ok(!/[<>&]/.test(data));
    assert.ok(data.includes('x\\u003c/script\\u003e\\u003cb\\u003e\\u0026amp;'));
    assert.equal(JSON.parse(data).products[0].files[0].tasks[1].progress, hostile);
    const code = inlineScript(html);
    assert.ok(code.includes("make('span', 'badge prog', '途中')"));
    assert.ok(code.includes("make('span', 'prog-note', task.progress)"));
    assert.ok(code.includes('ハーネス（plans）'));
    assert.ok(!html.includes('innerHTML'));
    assert.equal(html.split(/<script/i).length - 1, 2);
  });

  test('no task text can end the data element', () => {
    const html = renderHtml(smallModel());
    // Exactly two script elements exist: the data and the code.
    assert.equal(html.split(/<\/script/i).length - 1, 2);
    assert.equal(html.split(/<script/i).length - 1, 2);
    assert.ok(!html.includes('<!--'));
    assert.ok(!html.includes('alert(1)</script>'));
    assert.ok(!html.includes(LS) && !html.includes(PS), 'line separators are escaped');
    const data = dataBlock(html);
    assert.ok(!/[<>&]/.test(data), 'the data holds no <, > or &');
    assert.ok(data.includes('\\u003c/script\\u003e\\u003cscript\\u003ealert(1)'));
    assert.ok(data.includes('\\u003c!-- y \\u0026 z \\u2028\\u2029 end'));
    // The data element is closed by the page's own tag, right before the code.
    assert.ok(html.includes(`${data}</script>\n<script>(function clientMain(`));
  });

  test('the inline script compiles and holds the one formatSelection', () => {
    const html = renderHtml(smallModel());
    const code = inlineScript(html);
    assert.doesNotThrow(() => new vm.Script(code, { filename: 'board-inline.js' }));
    assert.ok(code.includes(formatSelection.toString()), 'formatSelection is inserted with toString()');
    assert.equal(code.split('function formatSelection(').length - 1, 1, 'there is a single implementation');
    assert.ok(!/<\/script/i.test(code));
  });

  test('a board of 400 ordinary tasks fits as it is', () => {
    const model = syntheticModel({ count: 400, titleLength: 120, detailLength: 300 });
    const board = fitBoard(model);
    assert.ok(board.bytes <= MAX_BOARD_BYTES);
    assert.equal(board.bytes, Buffer.byteLength(board.html, 'utf8'));
    assert.deepEqual(board.model, model);
    assert.deepEqual(board.warnings, []);
    assert.deepEqual(JSON.parse(dataBlock(board.html)).truncated, { details: false, titles: false });
  });

  test('truncation step 1: drops every detail', () => {
    const model = syntheticModel({ count: 300, titleLength: 40, detailLength: 1500 });
    assert.ok(Buffer.byteLength(renderHtml(model), 'utf8') > MAX_BOARD_BYTES, 'the full page is too large');
    const board = fitBoard(model);
    assert.ok(board.bytes <= MAX_BOARD_BYTES);
    assert.deepEqual(board.model.truncated, { details: true, titles: false });
    assert.ok(allTasks(board.model).every((t) => t.detail === ''));
    assert.deepEqual(
      allTasks(board.model).map((t) => t.title),
      allTasks(model).map((t) => t.title),
    );
    assert.equal(board.warnings.length, 1);
    assert.deepEqual(JSON.parse(dataBlock(board.html)), board.model);
    // The input is left alone.
    assert.deepEqual(model.truncated, { details: false, titles: false });
    assert.equal(allTasks(model)[0].detail.length, 1500);
  });

  test('truncation step 2: cuts titles to 160 characters', () => {
    const model = syntheticModel({ count: 1000, titleLength: 500, detailLength: 50 });
    const board = fitBoard(model);
    assert.ok(board.bytes <= MAX_BOARD_BYTES);
    assert.deepEqual(board.model.truncated, { details: true, titles: true });
    const titles = allTasks(board.model).map((t) => t.title);
    assert.ok(titles.every((title) => title.length === 160 && title.endsWith(ELLIPSIS)));
    assert.ok(titles[7].startsWith('T7 xxx'));
    assert.equal(board.warnings.length, 2);
    assert.equal(allTasks(model)[0].title.length, 500);
  });

  test('truncation step 2 without details sets only the titles flag', () => {
    const model = syntheticModel({ count: 1000, titleLength: 500 });
    const board = fitBoard(model);
    assert.deepEqual(board.model.truncated, { details: false, titles: true });
    assert.ok(allTasks(board.model).every((t) => t.title.length === 160));
    assert.equal(board.warnings.length, 1);
  });

  test('truncation step 3: cuts titles to 80 characters', () => {
    const model = syntheticModel({ count: 2000, titleLength: 500 });
    const board = fitBoard(model);
    assert.ok(board.bytes <= MAX_BOARD_BYTES);
    assert.deepEqual(board.model.truncated, { details: false, titles: true });
    assert.ok(allTasks(board.model).every((t) => t.title.length === 80 && t.title.endsWith(ELLIPSIS)));
    assert.equal(board.warnings.length, 2);
    assert.deepEqual(JSON.parse(dataBlock(board.html)), board.model);
  });

  test('short titles are left alone when long ones are cut', () => {
    const model = syntheticModel({ count: 1000, titleLength: 500 });
    model.products[0].files[0].tasks[0].title = 'short';
    model.products[0].files[0].tasks[1].title = 'y'.repeat(160);
    const tasks = allTasks(fitBoard(model).model);
    assert.equal(tasks[0].title, 'short');
    assert.equal(tasks[1].title, 'y'.repeat(160));
    assert.equal(tasks[2].title.length, 160);
  });

  test('refuses a board that cannot fit', () => {
    const model = syntheticModel({ count: 5000, titleLength: 500 });
    assert.throws(
      () => fitBoard(model),
      (error) => {
        assert.equal(error.name, 'DocsError');
        const m = /^board too large \((\d+) bytes > 440000\)\. Run with a product name to narrow it\.$/.exec(error.message);
        assert.ok(m, error.message);
        assert.ok(Number(m[1]) > MAX_BOARD_BYTES);
        return true;
      },
    );
    assert.equal(MAX_BOARD_BYTES, 440000);
  });
});

// ---------------------------------------------------------------------------
// The copied text
// ---------------------------------------------------------------------------

describe('formatSelection', () => {
  const generatedAt = new Date(2026, 11, 4, 23, 10, 42).toISOString(); // local time
  const header2 = '【/docs の選択】作業 2 件。上から順に、それぞれの［範囲］まで進めてください。';

  test('formats items with notes, headings and a global note', () => {
    const text = formatSelection({
      items: [
        {
          title: 'Stop で止めても動き出す',
          path: 'dev/beat/docs/backlog/backlog.md',
          line: 50,
          headings: ['A', 'B'],
          scopeLabel: '実装して PR・CI 合格まで',
          note: '  先に再現手順を確かめる ',
        },
        {
          title: '一覧の並びを\n   直す',
          path: 'dev/beat/docs/ui/tasks.md',
          line: 7,
          headings: [],
          scopeLabel: '調査のみ（コードは変えない）',
          note: '   ',
        },
      ],
      globalNote: '  急ぎません \n',
      generatedAt,
    });
    assert.equal(
      text,
      [
        header2,
        '1. ［範囲: 実装して PR・CI 合格まで］Stop で止めても動き出す',
        '   場所: dev/beat/docs/backlog/backlog.md:50（見出し: A › B）',
        '   メモ: 先に再現手順を確かめる',
        '2. ［範囲: 調査のみ（コードは変えない）］一覧の並びを 直す',
        '   場所: dev/beat/docs/ui/tasks.md:7',
        '全体メモ: 急ぎません',
        '（一覧の作成: 2026-12-04 23:10）',
      ].join('\n'),
    );
  });

  test('adds the in-progress note to the task line, leaving the first line alone', () => {
    const text = formatSelection({
      items: [
        { title: 'a', path: 'plans/x.md', line: 4, headings: [], progress: '  国内分は\n実装済み ', scopeLabel: 'S', note: '' },
        { title: 'b', path: 'plans/x.md', line: 9, headings: [], progress: '', scopeLabel: 'S', note: '' },
      ],
      globalNote: '',
      generatedAt,
    });
    assert.equal(
      text,
      [
        header2,
        '1. ［範囲: S］a（途中: 国内分は 実装済み）',
        '   場所: plans/x.md:4',
        '2. ［範囲: S］b',
        '   場所: plans/x.md:9',
        '（一覧の作成: 2026-12-04 23:10）',
      ].join('\n'),
    );
  });

  test('leaves out notes, headings and the global note when they are empty', () => {
    const text = formatSelection({
      items: [
        { title: 'one', path: 'dev/a/docs/x.md', line: 1, headings: [], scopeLabel: '計画まで（docs に計画を書く）', note: '' },
      ],
      globalNote: ' \n ',
      generatedAt,
    });
    assert.equal(
      text,
      [
        '【/docs の選択】作業 1 件。上から順に、それぞれの［範囲］まで進めてください。',
        '1. ［範囲: 計画まで（docs に計画を書く）］one',
        '   場所: dev/a/docs/x.md:1',
        '（一覧の作成: 2026-12-04 23:10）',
      ].join('\n'),
    );
    assert.ok(!text.endsWith('\n'));
  });

  test('tolerates missing optional fields', () => {
    const text = formatSelection({
      items: [{ title: 't', path: 'p.md', line: 3, scopeLabel: 's' }],
      generatedAt,
    });
    assert.equal(
      text,
      [
        '【/docs の選択】作業 1 件。上から順に、それぞれの［範囲］まで進めてください。',
        '1. ［範囲: s］t',
        '   場所: p.md:3',
        '（一覧の作成: 2026-12-04 23:10）',
      ].join('\n'),
    );
  });

  test('keeps a single heading and a multi-line global note', () => {
    const text = formatSelection({
      items: [
        { title: 'a', path: 'dev/a/docs/x.md', line: 12, headings: ['Only'], scopeLabel: 'S1', note: 'n1' },
        { title: 'b', path: 'dev/a/docs/y.md', line: 3, headings: ['X', 'Y', 'Z'], scopeLabel: 'S2', note: '' },
      ],
      globalNote: 'first\r\nsecond',
      generatedAt,
    });
    assert.equal(
      text,
      [
        header2,
        '1. ［範囲: S1］a',
        '   場所: dev/a/docs/x.md:12（見出し: Only）',
        '   メモ: n1',
        '2. ［範囲: S2］b',
        '   場所: dev/a/docs/y.md:3（見出し: X › Y › Z）',
        '全体メモ: first\nsecond',
        '（一覧の作成: 2026-12-04 23:10）',
      ].join('\n'),
    );
  });

  test('cuts a title to 400 characters plus an ellipsis', () => {
    const item = { path: 'dev/a/docs/x.md', line: 1, headings: [], scopeLabel: 'S', note: '' };
    const long = formatSelection({ items: [{ ...item, title: 'あ'.repeat(450) }], globalNote: '', generatedAt });
    assert.equal(long.split('\n')[1], '1. ［範囲: S］' + 'あ'.repeat(400) + ELLIPSIS);

    const exact = formatSelection({ items: [{ ...item, title: 'い'.repeat(400) }], globalNote: '', generatedAt });
    assert.equal(exact.split('\n')[1], '1. ［範囲: S］' + 'い'.repeat(400));

    const spaced = formatSelection({
      items: [{ ...item, title: '  a \t b\r\n\r\n c  ' }],
      globalNote: '',
      generatedAt,
    });
    assert.equal(spaced.split('\n')[1], '1. ［範囲: S］a b c');
  });

  test('numbers every item and pads the time', () => {
    const items = [];
    for (let i = 1; i <= 12; i++) items.push({ title: `t${i}`, path: 'dev/a/docs/x.md', line: i, headings: [], scopeLabel: 'S', note: '' });
    const text = formatSelection({ items, globalNote: '', generatedAt: new Date(2027, 0, 5, 3, 4, 0).toISOString() });
    const lines = text.split('\n');
    assert.equal(lines.length, 1 + 12 * 2 + 1);
    assert.equal(lines[0], '【/docs の選択】作業 12 件。上から順に、それぞれの［範囲］まで進めてください。');
    assert.equal(lines[19], '10. ［範囲: S］t10');
    assert.equal(lines[20], '   場所: dev/a/docs/x.md:10');
    assert.equal(lines[25], '（一覧の作成: 2027-01-05 03:04）');
  });

  test('returns an empty string when nothing is selected', () => {
    assert.equal(formatSelection({ items: [], globalNote: 'note', generatedAt }), '');
  });

  test('works when evaluated on its own, as it is inside the page', () => {
    const standalone = vm.runInNewContext(`(${formatSelection.toString()})`);
    const input = {
      items: [{ title: 'x', path: 'dev/a/docs/x.md', line: 2, headings: ['H'], scopeLabel: 'S', note: 'n' }],
      globalNote: 'g',
      generatedAt,
    };
    assert.equal(standalone(input), formatSelection(input));
  });
});

// ---------------------------------------------------------------------------
// The CLI
// ---------------------------------------------------------------------------

describe('CLI', () => {
  const tree = {
    'dev/alpha/docs/todo.md': [
      '# Todo',
      '- [ ] first task',
      '- [x] finished',
      `- [ ] sized ${EM} \`a.ts\` ${DOT} L ${DOT} 2026-01-05`,
      `- [ ] ${'w'.repeat(150)}`,
      '',
    ].join('\n'),
    'dev/alpha/docs/topic/more.md': '- [ ] another\n  with detail\n',
    'dev/beta/docs/b.md': '- [ ] beta task\n- [x] beta done\n',
  };

  test('build writes the board and prints one BOARD line', () => {
    const root = makeRoot(tree);
    const res = runCli(['build', '--root', root]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    const m = /^BOARD (.+) \((\d+) open tasks, (\d+) files, (\d+) products\)\n$/.exec(res.stdout);
    assert.ok(m, res.stdout);
    const expected = path.join(root, 'tmp', 'docs', 'board.html');
    assert.equal(m[1], expected.replace(/\\/g, '/'));
    assert.ok(path.isAbsolute(m[1]));
    assert.deepEqual([m[2], m[3], m[4]], ['5', '3', '2']);
    const html = fs.readFileSync(expected, 'utf8');
    assert.ok(Buffer.byteLength(html, 'utf8') <= MAX_BOARD_BYTES);
    const model = JSON.parse(dataBlock(html));
    assert.deepEqual(model.totals, { open: 5, done: 2, files: 3, products: 2 });
    assert.equal(model.root, root.replace(/\\/g, '/'));
    assert.doesNotThrow(() => new vm.Script(inlineScript(html)));
  });

  test('build plans and list plans select only the plans group', () => {
    const root = makeRoot({
      ...tree,
      'plans/h.md': '- [ ] harness task\n  - 途中: 次は離島\n',
      'plans/_inbox/d.md': '- [ ] draft\n',
    });
    const built = runCli(['build', 'plans', '--root', root]);
    assert.equal(built.status, 0, built.stderr);
    assert.match(built.stdout, /\(1 open tasks, 1 files, 1 products\)\n$/);
    const html = fs.readFileSync(path.join(root, 'tmp', 'docs', 'board.html'), 'utf8');
    assert.deepEqual(
      JSON.parse(dataBlock(html)).products.map((p) => p.name),
      ['plans'],
    );
    const listed = runCli(['list', 'plans', '--root', root]);
    assert.equal(listed.stdout, 'plans/h.md:1  [-] harness task  （途中: 次は離島）\nTOTAL 1 open, 0 done\n');
    const all = runCli(['list', '--root', root]);
    assert.ok(all.stdout.startsWith('plans/h.md:1  '));
    const json = JSON.parse(runCli(['list', '--json', '--root', root]).stdout);
    assert.equal(json.products[0].files[0].tasks[0].progress, '次は離島');
  });

  test('build takes a product and --out', () => {
    const root = makeRoot(tree);
    const out = path.join(root, 'elsewhere', 'deep', 'my-board.html');
    const res = runCli(['build', 'beta', '--out', out, '--root', root]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, `BOARD ${out.replace(/\\/g, '/')} (1 open tasks, 1 files, 1 products)\n`);
    assert.ok(fs.existsSync(out));
    assert.ok(!fs.existsSync(path.join(root, 'tmp', 'docs', 'board.html')), 'the default file is not written');
    const model = JSON.parse(dataBlock(fs.readFileSync(out, 'utf8')));
    assert.deepEqual(
      model.products.map((p) => p.name),
      ['beta'],
    );
  });

  test('build prints EMPTY, writes nothing and removes a stale default board', () => {
    const root = makeRoot({
      'dev/alpha/docs/done.md': '- [x] all done\n',
      'tmp/docs/board.html': 'stale',
      'tmp/docs/other.txt': 'kept',
    });
    const res = runCli(['build', '--root', root]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'EMPTY (no open tasks under plans/ or dev/*/docs)\n');
    assert.ok(!fs.existsSync(path.join(root, 'tmp', 'docs', 'board.html')));
    assert.ok(fs.existsSync(path.join(root, 'tmp', 'docs', 'other.txt')));

    const bare = makeRoot({});
    const res2 = runCli(['build', '--root', bare]);
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(res2.stdout, 'EMPTY (no open tasks under plans/ or dev/*/docs)\n');
    assert.ok(!fs.existsSync(path.join(bare, 'tmp')), 'nothing is created');
  });

  test('build warns when details had to be dropped', () => {
    const lines = [];
    for (let i = 0; i < 300; i++) {
      lines.push(`- [ ] タスク ${i}`);
      for (let j = 0; j < 4; j++) lines.push('  ' + 'あ'.repeat(149));
    }
    const root = makeRoot({ 'dev/alpha/docs/big.md': lines.join('\n') + '\n' });
    const res = runCli(['build', '--root', root]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^BOARD .+ \(300 open tasks, 1 files, 1 products\)\n$/);
    assert.match(res.stderr, /^WARNING: /);
    const html = fs.readFileSync(path.join(root, 'tmp', 'docs', 'board.html'), 'utf8');
    assert.ok(Buffer.byteLength(html, 'utf8') <= MAX_BOARD_BYTES);
    const model = JSON.parse(dataBlock(html));
    assert.deepEqual(model.truncated, { details: true, titles: false });
    assert.equal(allTasks(model).length, 300);
  });

  test('build fails with exit 1 when the board cannot fit', () => {
    const lines = [];
    for (let i = 0; i < 1500; i++) lines.push(`- [ ] ${i} ${'長'.repeat(100)}`);
    const root = makeRoot({ 'dev/alpha/docs/huge.md': lines.join('\n') + '\n' });
    const res = runCli(['build', '--root', root]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /^ERROR: board too large \(\d+ bytes > 440000\)\. Run with a product name to narrow it\.\n$/);
    assert.ok(!fs.existsSync(path.join(root, 'tmp')), 'nothing is written');
  });

  test('list prints one line per open task and a total', () => {
    const root = makeRoot(tree);
    const res = runCli(['list', '--root', root]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(
      res.stdout,
      [
        'dev/alpha/docs/todo.md:2  [-] first task',
        'dev/alpha/docs/todo.md:4  [L] sized',
        `dev/alpha/docs/todo.md:5  [-] ${'w'.repeat(100)}`,
        'dev/alpha/docs/topic/more.md:1  [-] another',
        'dev/beta/docs/b.md:1  [-] beta task',
        'TOTAL 5 open, 2 done',
        '',
      ].join('\n'),
    );
    const one = runCli(['list', 'beta', '--root', root]);
    assert.equal(one.status, 0, one.stderr);
    assert.equal(one.stdout, 'dev/beta/docs/b.md:1  [-] beta task\nTOTAL 1 open, 1 done\n');
    assert.ok(!fs.existsSync(path.join(root, 'tmp')), 'list writes nothing');
  });

  test('list --json prints the model', () => {
    const root = makeRoot(tree);
    const res = runCli(['list', '--json', '--root', root]);
    assert.equal(res.status, 0, res.stderr);
    const model = JSON.parse(res.stdout);
    assert.deepEqual(Object.keys(model), ['generatedAt', 'root', 'products', 'totals', 'truncated']);
    assert.ok(!Number.isNaN(Date.parse(model.generatedAt)));
    assert.equal(model.root, root.replace(/\\/g, '/'));
    assert.deepEqual(model.totals, { open: 5, done: 2, files: 3, products: 2 });
    assert.deepEqual(model.truncated, { details: false, titles: false });
    const expected = buildModel(scan(root), { root, generatedAt: model.generatedAt });
    assert.deepEqual(model, expected);
    assert.equal(model.products[0].files[1].tasks[0].detail, 'with detail');
    assert.equal(model.products[0].files[0].tasks[1].size, 'L');
  });

  test('clean removes tmp/docs and nothing else', () => {
    const root = makeRoot({ ...tree, 'tmp/keep/me.txt': 'keep' });
    assert.equal(runCli(['build', '--root', root]).status, 0);
    assert.ok(fs.existsSync(path.join(root, 'tmp', 'docs', 'board.html')));
    const first = runCli(['clean', '--root', root]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, 'CLEANED\n');
    assert.ok(!fs.existsSync(path.join(root, 'tmp', 'docs')));
    assert.ok(fs.existsSync(path.join(root, 'tmp', 'keep', 'me.txt')));
    const second = runCli(['clean', '--root', root]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, 'NOTHING\n');
  });

  test('without --root, build and clean use the cwd (the session folder), not the root', () => {
    const session = makeRoot({ 'tmp/keep/me.txt': 'keep' });
    const built = runCli(['build', 'plans'], session);
    assert.equal(built.status, 0, built.stderr);
    const m = /^BOARD (.+?) \(/.exec(built.stdout);
    if (m) assert.equal(path.resolve(m[1]), path.join(session, 'tmp', 'docs', 'board.html'));
    else assert.match(built.stdout, /^EMPTY/);
    const own = path.join(session, 'tmp', 'docs', 'own.txt');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, 'not ours');
    assert.equal(runCli(['clean'], session).stdout, 'CLEANED\n');
    assert.ok(fs.existsSync(own), 'a folder that holds other files keeps them');
    assert.ok(!fs.existsSync(path.join(session, 'tmp', 'docs', 'board.html')));
    fs.rmSync(own);
    assert.equal(runCli(['clean'], session).stdout, 'CLEANED\n');
    assert.ok(!fs.existsSync(path.join(session, 'tmp', 'docs')));
    assert.ok(fs.existsSync(path.join(session, 'tmp', 'keep', 'me.txt')));
  });

  test('clean refuses a tmp/docs that points outside tmp', (t) => {
    const root = makeRoot({ 'precious/data.txt': 'do not delete', 'tmp/.keep': '' });
    if (!makeDirLink(path.join(root, 'precious'), path.join(root, 'tmp', 'docs'))) {
      t.skip('directory links cannot be created here');
      return;
    }
    const res = runCli(['clean', '--root', root]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /^ERROR: /);
    assert.ok(fs.existsSync(path.join(root, 'precious', 'data.txt')));
  });

  test('exit code 2 with usage for unknown commands and bad arguments', () => {
    const root = makeRoot(tree);
    const cases = [
      [],
      ['frobnicate'],
      ['--help'],
      ['build', '--nope', '--root', root],
      ['build', 'alpha', 'beta', '--root', root],
      ['build', '--root'],
      ['build', '--root', root, '--out'],
      ['build', '--json', '--root', root],
      ['list', '--out', 'x.html', '--root', root],
      ['clean', 'alpha', '--root', root],
      ['clean', '--json', '--root', root],
    ];
    for (const args of cases) {
      const res = runCli(args);
      assert.equal(res.status, 2, `exit code for ${JSON.stringify(args)}`);
      assert.equal(res.stdout, '');
      assert.ok(res.stderr.includes('docs.mjs build'), 'usage is printed');
      assert.ok(res.stderr.includes('docs.mjs list'));
      assert.ok(res.stderr.includes('docs.mjs clean'));
    }
    assert.ok(!fs.existsSync(path.join(root, 'tmp')), 'nothing was written');
  });

  test('exit code 1 with ERROR for unknown or unsafe product names', () => {
    const root = makeRoot(tree);
    for (const product of ['gamma', '..', 'a/b', 'a\\b', '../alpha', '']) {
      for (const cmd of ['build', 'list']) {
        const res = runCli([cmd, product, '--root', root]);
        assert.equal(res.status, 1, `exit code for ${cmd} ${JSON.stringify(product)}`);
        assert.equal(res.stdout, '');
        assert.match(res.stderr, /^ERROR: .+\n$/);
      }
    }
    assert.ok(!fs.existsSync(path.join(root, 'tmp')), 'nothing was written');
  });
});
