#!/usr/bin/env node
// Local-only version control for document folders.
//
//   node .claude/scripts/docs-repo.mjs init <folder>            create the folder's own git repository
//   node .claude/scripts/docs-repo.mjs save <folder> [message]  record every change in it (add + commit)
//   node .claude/scripts/docs-repo.mjs status [folder]          show the state of one or all document folders
//
// <folder> is `plans` (workspace documents) or `dev/<product>/kanban` (that product's documents).
// Nothing else is accepted.
//
// Why a separate repository per folder: these documents must never reach GitHub, but the owner
// still wants history. Each folder is its own repository on a branch named `local`, with no remote
// and a pre-push hook that rejects every push. A kanban folder is also added to its product
// repository's .git/info/exclude, so the product repository never sees it.
//
// The script runs git itself, so recording documents is one command with no staging step.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BRANCH = 'local';
const HOOK_MARK = 'docs-repo: local-only';
const PRE_PUSH =
  '#!/bin/sh\n' +
  '# ' + HOOK_MARK + '\n' +
  'echo "This repository holds local-only documents. Pushing is disabled (.claude/scripts/docs-repo.mjs)." >&2\n' +
  'exit 1\n';

export function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

// Accepts `plans` or `dev/<product>/kanban` (relative to root, or absolute inside root).
// Returns { rel, abs, product } or throws with a message the caller prints.
export function resolveFolder(root, input) {
  if (!input) throw new Error('folder is required: plans or dev/<product>/kanban');
  const abs = path.resolve(root, input);
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (rel === 'plans') return { rel, abs, product: null };
  const m = /^dev\/([^/]+)\/kanban$/.exec(rel);
  if (m && m[1] !== '.' && m[1] !== '..') return { rel, abs, product: m[1] };
  throw new Error('not a document folder: ' + input + ' (allowed: plans, dev/<product>/kanban)');
}

function git(dir, args, opts = {}) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, ...opts });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function isOwnRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

function ensurePrePush(dir) {
  const hook = path.join(dir, '.git', 'hooks', 'pre-push');
  let current = '';
  try {
    current = fs.readFileSync(hook, 'utf8');
  } catch {}
  if (current === PRE_PUSH) return false;
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, PRE_PUSH, { mode: 0o755 });
  try {
    fs.chmodSync(hook, 0o755);
  } catch {}
  return true;
}

function ensureIdentity(dir) {
  if (!git(dir, ['config', 'user.name']).out) git(dir, ['config', 'user.name', 'docs']);
  if (!git(dir, ['config', 'user.email']).out) git(dir, ['config', 'user.email', 'docs@localhost']);
}

// Keeps the product repository from ever seeing its kanban folder. Idempotent.
// Returns 'added' | 'present' | 'no-product-repo'.
export function ensureExcluded(root, folder) {
  if (!folder.product) return 'present';
  const productGit = path.join(root, 'dev', folder.product, '.git');
  let st;
  try {
    st = fs.statSync(productGit);
  } catch {
    return 'no-product-repo';
  }
  if (!st.isDirectory()) return 'no-product-repo';
  const file = path.join(productGit, 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {}
  if (text.split(/\r?\n/).some((l) => l.trim() === '/kanban/')) return 'present';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + '/kanban/\n');
  return 'added';
}

// Files under kanban/ that the product repository itself already tracks. The exclude entry only
// hides untracked files, so these would keep being committed and pushed with the product.
export function trackedByProduct(root, folder) {
  if (!folder.product) return 0;
  const product = path.join(root, 'dev', folder.product);
  if (!fs.existsSync(path.join(product, '.git'))) return 0;
  const r = git(product, ['ls-files', '--', 'kanban']);
  return r.ok && r.out ? r.out.split('\n').length : 0;
}

function trackedMessage(root, folder, n) {
  const product = path.join(root, 'dev', folder.product).split(path.sep).join('/');
  return (
    'the ' + folder.product + ' repository itself tracks ' + n + ' file' + (n === 1 ? '' : 's') + ' under kanban/, ' +
    'so they keep going to GitHub with the product. With the owner\'s yes, run: git -C ' + product +
    ' rm -r --cached kanban   then commit that in the product repository (the files stay on disk)'
  );
}

function refuseIfTracked(root, folder) {
  const n = trackedByProduct(root, folder);
  if (n > 0) throw new Error(trackedMessage(root, folder, n));
}

export function init(root, input) {
  const folder = resolveFolder(root, input);
  refuseIfTracked(root, folder);
  const lines = [];
  fs.mkdirSync(folder.abs, { recursive: true });
  if (!isOwnRepo(folder.abs)) {
    const r = git(folder.abs, ['init', '-b', BRANCH]);
    if (!r.ok) throw new Error('git init failed: ' + r.err);
    lines.push('INIT ' + folder.rel + ' (branch ' + BRANCH + ', never pushed)');
  } else {
    lines.push('EXISTS ' + folder.rel);
  }
  git(folder.abs, ['config', 'push.default', 'nothing']);
  ensureIdentity(folder.abs);
  ensurePrePush(folder.abs);
  const ex = ensureExcluded(root, folder);
  if (ex === 'added') lines.push('EXCLUDED /kanban/ from the ' + folder.product + ' repository');
  if (ex === 'no-product-repo') {
    lines.push('NOTE dev/' + folder.product + ' is not a git repository yet; the exclude is added on the next save');
  }
  if (!git(folder.abs, ['rev-parse', '--verify', 'HEAD']).ok) {
    git(folder.abs, ['add', '-A']);
    const c = git(folder.abs, ['commit', '--allow-empty', '-m', 'start ' + folder.rel]);
    if (!c.ok) throw new Error('first commit failed: ' + c.err);
  }
  return lines;
}

export function save(root, input, message) {
  const folder = resolveFolder(root, input);
  refuseIfTracked(root, folder);
  const lines = [];
  if (!fs.existsSync(folder.abs) || !isOwnRepo(folder.abs)) lines.push(...init(root, input));
  ensurePrePush(folder.abs);
  ensureIdentity(folder.abs);
  if (ensureExcluded(root, folder) === 'added') {
    lines.push('EXCLUDED /kanban/ from the ' + folder.product + ' repository');
  }
  const add = git(folder.abs, ['add', '-A']);
  if (!add.ok) throw new Error('git add failed: ' + add.err);
  const staged = git(folder.abs, ['diff', '--cached', '--name-only']).out;
  const count = staged ? staged.split('\n').length : 0;
  if (count === 0) {
    lines.push('NOTHING ' + folder.rel + ' (no changes)');
    return lines;
  }
  const msg = (message || '').trim() || 'save ' + count + ' file' + (count === 1 ? '' : 's');
  const c = git(folder.abs, ['commit', '-q', '-m', msg]);
  if (!c.ok) throw new Error('git commit failed: ' + (c.err || c.out));
  const sha = git(folder.abs, ['rev-parse', '--short', 'HEAD']).out;
  lines.push('SAVED ' + folder.rel + ' ' + sha + ' (' + count + ' file' + (count === 1 ? '' : 's') + ')');
  return lines;
}

// Every document folder that exists: plans, then dev/<product>/kanban sorted by product.
export function listFolders(root) {
  const found = [];
  if (fs.existsSync(path.join(root, 'plans'))) found.push('plans');
  let products = [];
  try {
    products = fs
      .readdirSync(path.join(root, 'dev'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {}
  for (const p of products) {
    if (fs.existsSync(path.join(root, 'dev', p, 'kanban'))) found.push('dev/' + p + '/kanban');
  }
  return found;
}

export function status(root, input) {
  const targets = input ? [resolveFolder(root, input).rel] : listFolders(root);
  if (targets.length === 0) return ['NONE no document folders yet (create one with: init plans)'];
  const lines = [];
  for (const rel of targets) {
    const folder = resolveFolder(root, rel);
    if (!fs.existsSync(folder.abs)) {
      lines.push(rel + ': missing');
      continue;
    }
    const tracked = trackedByProduct(root, folder);
    if (!isOwnRepo(folder.abs)) {
      lines.push(
        rel + ': NOT A REPOSITORY (run: init ' + rel + ')' + (tracked ? ' | WARNING ' + trackedMessage(root, folder, tracked) : '')
      );
      continue;
    }
    const dirty = git(folder.abs, ['status', '--porcelain']).out;
    const unsaved = dirty ? dirty.split('\n').length : 0;
    const last = git(folder.abs, ['log', '-1', '--format=%cd %s', '--date=format:%Y-%m-%d %H:%M']).out || 'no commits';
    const branch = git(folder.abs, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
    const remotes = git(folder.abs, ['remote']).out;
    let hookOk = false;
    try {
      hookOk = fs.readFileSync(path.join(folder.abs, '.git', 'hooks', 'pre-push'), 'utf8') === PRE_PUSH;
    } catch {}
    const warn = [];
    if (tracked) warn.push(trackedMessage(root, folder, tracked));
    if (remotes) warn.push('HAS REMOTE: ' + remotes.split('\n').join(',') + ' (remove it)');
    if (!hookOk) warn.push('push guard missing (run: save ' + rel + ')');
    if (folder.product && ensureExcludedCheck(root, folder) === false) {
      warn.push('not excluded from the product repository (run: save ' + rel + ')');
    }
    lines.push(
      rel + ': branch ' + branch + ', unsaved ' + unsaved + ', last ' + last + (warn.length ? ' | WARNING ' + warn.join('; ') : '')
    );
  }
  return lines;
}

// true = excluded, false = product repository exists but does not exclude kanban, null = no product repository
function ensureExcludedCheck(root, folder) {
  const file = path.join(root, 'dev', folder.product, '.git', 'info', 'exclude');
  if (!fs.existsSync(path.join(root, 'dev', folder.product, '.git'))) return null;
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).some((l) => l.trim() === '/kanban/');
  } catch {
    return false;
  }
}

export function main(argv) {
  const args = [...argv];
  let root = defaultRoot();
  const i = args.indexOf('--root');
  if (i !== -1) {
    root = path.resolve(args[i + 1] || '');
    args.splice(i, 2);
  }
  const [cmd, folder, ...rest] = args;
  try {
    let lines;
    if (cmd === 'init') lines = init(root, folder);
    else if (cmd === 'save') lines = save(root, folder, rest.join(' '));
    else if (cmd === 'status') lines = status(root, folder);
    else {
      console.error('usage: docs-repo.mjs init <folder> | save <folder> [message] | status [folder]');
      console.error('<folder> is plans or dev/<product>/kanban');
      return 2;
    }
    for (const l of lines) console.log(l);
    return 0;
  } catch (e) {
    console.error('ERROR ' + e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
