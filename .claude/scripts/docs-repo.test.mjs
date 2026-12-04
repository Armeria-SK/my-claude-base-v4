// Tests for docs-repo.mjs: local-only repositories for plans/ and dev/<product>/docs/.
// Fixtures live under <repo>/tmp/ (never the OS temp directory) and are removed afterwards.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { init, save, status, resolveFolder, listFolders, ensureExcluded, BRANCH } from './docs-repo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(HERE, 'docs-repo.mjs');
const made = [];
let seq = 0;

function fixture() {
  const root = path.join(REPO, 'tmp', 'test-docs-repo-' + process.pid + '-' + ++seq);
  fs.mkdirSync(root, { recursive: true });
  made.push(root);
  return root;
}
function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
function write(root, rel, text) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  try {
    fs.rmdirSync(path.join(REPO, 'tmp'));
  } catch {}
});

test('resolveFolder accepts only plans and dev/<product>/docs', () => {
  const root = fixture();
  assert.deepStrictEqual(resolveFolder(root, 'plans').rel, 'plans');
  assert.deepStrictEqual(resolveFolder(root, 'dev/app/docs'), {
    rel: 'dev/app/docs',
    abs: path.join(root, 'dev', 'app', 'docs'),
    product: 'app',
  });
  assert.strictEqual(resolveFolder(root, path.join(root, 'plans')).rel, 'plans');
  for (const bad of ['', 'tasks', 'dev/app', 'dev/app/src', 'plans/harness', '..', 'dev/app/docs/x', '.']) {
    assert.throws(() => resolveFolder(root, bad), /folder is required|not a document folder/, bad);
  }
});

test('init creates a repository on the local branch with a first commit and a push guard', () => {
  const root = fixture();
  const lines = init(root, 'plans');
  assert.match(lines[0], /^INIT plans/);
  const dir = path.join(root, 'plans');
  assert.strictEqual(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').out, BRANCH);
  assert.strictEqual(git(dir, 'rev-parse', '--show-toplevel').out.toLowerCase(), dir.split(path.sep).join('/').toLowerCase());
  assert.strictEqual(git(dir, 'rev-list', '--count', 'HEAD').out, '1');
  assert.match(fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), 'utf8'), /exit 1/);
  assert.match(init(root, 'plans')[0], /^EXISTS plans/);
  assert.strictEqual(git(dir, 'rev-list', '--count', 'HEAD').out, '1');
});

test('save records changes, reports the count, and does nothing when clean', () => {
  const root = fixture();
  init(root, 'plans');
  write(root, 'plans/harness/design.md', '# design\n');
  write(root, 'plans/_inbox/draft.md', 'draft\n');
  const saved = save(root, 'plans', 'add harness design');
  assert.match(saved.at(-1), /^SAVED plans [0-9a-f]{7,} \(2 files\)$/);
  const dir = path.join(root, 'plans');
  assert.strictEqual(git(dir, 'log', '-1', '--format=%s').out, 'add harness design');
  assert.strictEqual(git(dir, 'status', '--porcelain').out, '');
  assert.deepStrictEqual(save(root, 'plans'), ['NOTHING plans (no changes)']);
  fs.rmSync(path.join(dir, '_inbox', 'draft.md'));
  assert.match(save(root, 'plans').at(-1), /^SAVED plans [0-9a-f]{7,} \(1 file\)$/);
  assert.strictEqual(git(dir, 'log', '-1', '--format=%s').out, 'save 1 file');
});

test('save on a folder that is not a repository yet creates it first', () => {
  const root = fixture();
  write(root, 'plans/research/notes.md', 'notes\n');
  const lines = save(root, 'plans');
  assert.match(lines[0], /^INIT plans/);
  assert.strictEqual(git(path.join(root, 'plans'), 'ls-files').out, 'research/notes.md');
});

test('a docs folder is hidden from its product repository', () => {
  const root = fixture();
  const product = path.join(root, 'dev', 'app');
  fs.mkdirSync(product, { recursive: true });
  assert.strictEqual(git(product, 'init', '-b', 'main').status, 0);
  write(root, 'dev/app/src/a.js', 'a\n');
  write(root, 'dev/app/docs/login/tasks.md', '- [ ] add login\n');
  const lines = init(root, 'dev/app/docs');
  assert.ok(lines.includes('EXCLUDED /docs/ from the app repository'), lines.join('\n'));
  assert.strictEqual(git(product, 'status', '--porcelain', '--untracked-files=all').out, '?? src/a.js');
  assert.strictEqual(git(path.join(product, 'docs'), 'ls-files').out, 'login/tasks.md');
  assert.strictEqual(ensureExcluded(root, resolveFolder(root, 'dev/app/docs')), 'present');
  const exclude = fs.readFileSync(path.join(product, '.git', 'info', 'exclude'), 'utf8');
  assert.strictEqual(exclude.split('\n').filter((l) => l === '/docs/').length, 1);
});

test('a docs folder made before the product repository is excluded on the next save', () => {
  const root = fixture();
  write(root, 'dev/app/docs/idea.md', '- [ ] idea\n');
  const first = init(root, 'dev/app/docs');
  assert.ok(first.some((l) => l.startsWith('NOTE dev/app is not a git repository yet')), first.join('\n'));
  const product = path.join(root, 'dev', 'app');
  assert.strictEqual(git(product, 'init', '-b', 'main').status, 0);
  write(root, 'dev/app/docs/idea.md', '- [x] idea\n');
  const lines = save(root, 'dev/app/docs');
  assert.ok(lines.includes('EXCLUDED /docs/ from the app repository'), lines.join('\n'));
  assert.strictEqual(git(product, 'status', '--porcelain').out, '');
});

function productWithTrackedDocs(root) {
  const product = path.join(root, 'dev', 'app');
  fs.mkdirSync(product, { recursive: true });
  assert.strictEqual(git(product, 'init', '-b', 'main').status, 0);
  git(product, 'config', 'user.name', 't');
  git(product, 'config', 'user.email', 't@example.invalid');
  write(root, 'dev/app/docs/index.md', '- [ ] product checklist\n');
  git(product, 'add', '-A');
  assert.strictEqual(git(product, 'commit', '-q', '-m', 'track docs').status, 0);
  return product;
}

test('a product that tracks its own docs/ is refused in plain Japanese, with no advice to untrack', () => {
  const root = fixture();
  const product = productWithTrackedDocs(root);
  const refusal = /docs\/ を自分のファイル（1 個）として使っている.*オーナーに伝えて/;
  assert.throws(() => init(root, 'dev/app/docs'), refusal);
  assert.throws(() => save(root, 'dev/app/docs'), refusal);
  assert.throws(() => init(root, 'dev/app/docs'), (e) => !/rm -r|--cached/.test(e.message));
  assert.strictEqual(fs.existsSync(path.join(product, 'docs', '.git')), false);
  assert.strictEqual(git(product, 'ls-files').out, 'docs/index.md');
  assert.deepStrictEqual(listFolders(root), []);
});

test('a plain untracked docs/ without its own .git is not a document folder', () => {
  const root = fixture();
  write(root, 'dev/site/docs/index.md', '- [ ] x\n');
  assert.deepStrictEqual(listFolders(root), []);
  assert.deepStrictEqual(status(root), ['NONE no document folders yet (create one with: init plans)']);
});

test('a normal local docs repo is still created and hidden from the product', () => {
  const root = fixture();
  const product = path.join(root, 'dev', 'app');
  fs.mkdirSync(product, { recursive: true });
  assert.strictEqual(git(product, 'init', '-b', 'main').status, 0);
  assert.match(init(root, 'dev/app/docs')[0], /^INIT dev\/app\/docs/);
  assert.deepStrictEqual(listFolders(root), ['dev/app/docs']);
  assert.strictEqual(git(product, 'status', '--porcelain').out, '');
});

test('pushing a document repository is rejected even when a remote is added by hand', () => {
  const root = fixture();
  init(root, 'plans');
  write(root, 'plans/a.md', 'a\n');
  save(root, 'plans');
  const bare = path.join(root, 'remote.git');
  assert.strictEqual(spawnSync('git', ['init', '--bare', '-b', 'main', bare]).status, 0);
  const dir = path.join(root, 'plans');
  git(dir, 'remote', 'add', 'origin', bare);
  const push = git(dir, 'push', 'origin', BRANCH);
  assert.notStrictEqual(push.status, 0);
  assert.match(push.err, /local-only documents/);
  assert.strictEqual(spawnSync('git', ['-C', bare, 'rev-parse', '--verify', BRANCH]).status !== 0, true);
  assert.match(status(root, 'plans')[0], /WARNING HAS REMOTE: origin/);
});

test('status lists every document folder with its unsaved count', () => {
  const root = fixture();
  assert.deepStrictEqual(status(root), ['NONE no document folders yet (create one with: init plans)']);
  init(root, 'plans');
  write(root, 'plans/a.md', 'a\n');
  write(root, 'dev/zeta/docs/t.md', '- [ ] t\n');
  write(root, 'dev/alpha/docs/t.md', '- [ ] t\n');
  init(root, 'dev/alpha/docs');
  assert.deepStrictEqual(listFolders(root), ['plans', 'dev/alpha/docs']);
  const lines = status(root);
  assert.match(lines[0], /^plans: branch local, unsaved 1, last \d{4}-\d{2}-\d{2} \d{2}:\d{2} start plans$/);
  assert.match(lines[1], /^dev\/alpha\/docs: branch local, unsaved 0, /);
  assert.strictEqual(lines.length, 2);
});

test('CLI: init, save, status and the error paths', () => {
  const root = fixture();
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
  const a = run('init', 'plans');
  assert.strictEqual(a.status, 0, a.stderr);
  assert.match(a.stdout, /^INIT plans/);
  write(root, 'plans/x.md', 'x\n');
  const b = run('save', 'plans', 'note', 'about', 'x');
  assert.match(b.stdout, /SAVED plans [0-9a-f]+ \(1 file\)/);
  assert.strictEqual(git(path.join(root, 'plans'), 'log', '-1', '--format=%s').out, 'note about x');
  assert.match(run('status').stdout, /^plans: branch local, unsaved 0/);
  const bad = run('save', 'tasks');
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /^ERROR not a document folder: tasks/);
  assert.strictEqual(run('bogus').status, 2);
});
