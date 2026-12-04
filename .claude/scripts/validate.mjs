#!/usr/bin/env node
// Harness self-check: node .claude/scripts/validate.mjs [--root <dir>]   (exit 0 = PASS, 1 = FAIL)
// Prints "PASS <check>" or "FAIL <check>: <reason>" for each check, then "VERDICT: PASS|FAIL".
// Every check reads the tree under the root (default: the checkout this script lives in), so the test
// points it at fixtures instead of mutating live files. Node built-ins only; importing runs nothing.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SELF_REL = '.claude/scripts/validate.mjs';
export const DEFAULT_ROOT = path.resolve(path.dirname(SELF), '..', '..');

// A line cap alone is useless: the old CLAUDE.md was 163 lines but 28 KB.
const CLAUDE_MD_MAX_LINES = 80;
const CLAUDE_MD_MAX_CHARS = 6000;
const RULES_MAX_CHARS = 6000;
const SWITCH_COMMANDS = ['env-copy', 'auto-merge'];
// Local state that must never reach the repository (a committed switch file would switch it on in every clone).
const GITIGNORE_LINES = ['.claude/logs/', '/tmp/', '/plans/', '/dev/', '.claude/env-copy.json', '.claude/auto-merge.json'];
// Machinery that v4 removed. This script is the only file allowed to spell these names.
const REMOVED = ['fable-mode', 'enforce-model-tier', 'quality-loop', 'CLAUDE.md §', 'planner-deep', 'reviewer-deep', 'lessons-archive', 'deviations.md', 'tasks/todo', 'LATEST SESSION REPORT'];

const read = (p) => fs.readFileSync(p, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const stat = (p) => { try { return fs.statSync(p); } catch { return null; } };
const isFile = (p) => Boolean(stat(p)?.isFile());
const isDir = (p) => Boolean(stat(p)?.isDirectory());
const entries = (dir) => (isDir(dir) ? fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)) : []);
const filesIn = (dir, re) => entries(dir).filter((e) => e.isFile() && re.test(e.name)).map((e) => path.join(dir, e.name));
const walk = (dir) => entries(dir).flatMap((e) => {
  if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(path.join(dir, e.name));
  return e.isFile() ? [path.join(dir, e.name)] : [];
});
const isTest = (file) => /\.test\./.test(path.basename(file));

// Top-level keys of a leading "---" block, or null when there is none. Quotes are stripped and the
// indented lines after a key are appended to it, so `description: >` yields its text, not ">".
export function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!m) return null;
  const fm = {};
  let key = null;
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) {
      key = kv[1];
      const value = kv[2].trim();
      fm[key] = /^[>|][+-]?$/.test(value) ? '' : value.replace(/^(["'])(.*)\1$/, '$2').trim();
    } else if (key && /^\s+\S/.test(line)) fm[key] = `${fm[key]} ${line.trim()}`.trim();
    // Body text read as frontmatter: the closing "---" was lost or glued to another line.
    else if (line.trim() && !/^(#|- )/.test(line)) fm.__stray = line.slice(0, 60);
  }
  return fm;
}

function loadSettings(root) {
  const file = path.join(root, '.claude', 'settings.json');
  if (!isFile(file)) return { error: '.claude/settings.json is missing' };
  try {
    const value = JSON.parse(read(file));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: '.claude/settings.json is not a JSON object' };
    return { value };
  } catch (e) {
    return { error: `.claude/settings.json is not valid JSON (${e.message})` };
  }
}

// Every hook command of every event: settings.hooks.<Event>[].hooks[].command.
const hookCommands = (settings) => Object.values(settings.hooks ?? {})
  .flatMap((groups) => (Array.isArray(groups) ? groups : []))
  .flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
  .map((hook) => hook?.command)
  .filter((command) => typeof command === 'string');

// Files under .claude/ that a command names as "$CLAUDE_PROJECT_DIR/.claude/<path>" (or with ${...}).
const REF = /\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)[\\/]+(\.claude[\\/][^\s"'`;|&<>()]+)/g;
const refs = (command) => [...String(command ?? '').matchAll(REF)].map((m) => m[1].replace(/\\/g, '/'));

// a. settings.json exists and parses.
export function checkSettings(root) {
  const settings = loadSettings(root);
  return settings.error ? [settings.error] : [];
}

// b. Every wired file exists. A hook whose file is missing exits non-zero without blocking, so the guard is silently off.
export function checkWiringExists(root) {
  const settings = loadSettings(root);
  if (settings.error) return ['settings.json is unreadable, so no command could be checked'];
  const hookRefs = hookCommands(settings.value).flatMap(refs);
  const all = new Set([...hookRefs, ...refs(settings.value.statusLine?.command)]);
  const out = [...all].filter((r) => !isFile(path.join(root, r))).map((r) => `${r} is wired in settings.json but the file is missing`);
  // Without this, a settings.json that wires nothing would pass by having nothing to check.
  if (!hookRefs.length) out.push('no hook command references a file under .claude/');
  return out;
}

// c. Every hook file is wired; an unwired hook is dead code that looks like a guard.
export function checkWiringComplete(root) {
  const settings = loadSettings(root);
  if (settings.error) return ['settings.json is unreadable, so no hook is wired'];
  const wired = new Set(hookCommands(settings.value).flatMap(refs));
  return filesIn(path.join(root, '.claude', 'hooks'), /\.js$/)
    .map((f) => `.claude/hooks/${path.basename(f)}`)
    .filter((r) => !wired.has(r))
    .map((r) => `${r} is not referenced by any hook command in settings.json`);
}

// d. Relative require / import targets exist. Only quoted literals are read; a dynamic path is not judged.
const LOCAL = String.raw`(['"])(\.{1,2}/[^'"\n]+)\1`;
const IMPORTS = [
  // require('./x') and createRequire(import.meta.url)('./x'): the extension may be left out.
  [new RegExp(String.raw`\brequire\s*\(\s*${LOCAL}`, 'g'), true],
  [new RegExp(String.raw`\)\s*\(\s*${LOCAL}\s*\)`, 'g'), true],
  // import ... from './x', import './x', import('./x'): the path is taken as written.
  [new RegExp(String.raw`\b(?:from|import)\s*\(?\s*${LOCAL}`, 'g'), false],
];
export function checkRequires(root) {
  const claude = path.join(root, '.claude');
  const files = [
    ...filesIn(path.join(claude, 'hooks'), /\.js$/),
    ...filesIn(path.join(claude, 'hooks', 'lib'), /\.js$/),
    ...filesIn(path.join(claude, 'scripts'), /\.mjs$/),
  ].filter((f) => !isTest(f));
  const out = [];
  for (const file of files) {
    // Whole-line comments are dropped: usage examples in them are not code.
    const code = read(file).split('\n').filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join('\n');
    const missing = new Set();
    for (const [re, loose] of IMPORTS) {
      for (const m of code.matchAll(re)) {
        const base = path.resolve(path.dirname(file), m[2]);
        const tries = loose ? [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')] : [base];
        if (!tries.some(isFile)) missing.add(m[2]);
      }
    }
    const rel = path.relative(root, file).split(path.sep).join('/');
    for (const target of missing) out.push(`${rel} loads ${target}, which does not exist`);
  }
  return out;
}

// e. Owner switches: only the owner may invoke them, so the model must not be able to.
export function checkSwitchCommands(root) {
  const out = [];
  for (const name of SWITCH_COMMANDS) {
    const rel = `.claude/commands/${name}.md`;
    if (!isFile(path.join(root, rel))) { out.push(`${rel} is missing`); continue; }
    const fm = frontmatter(read(path.join(root, rel)));
    if (!fm || fm.__stray || fm['disable-model-invocation'] !== 'true') {
      out.push(`${rel} must carry "disable-model-invocation: true" in its frontmatter`);
    }
  }
  return out;
}

// f. Each skill has the frontmatter Claude Code needs to list and trigger it.
export function checkSkills(root) {
  const out = [];
  for (const e of entries(path.join(root, '.claude', 'skills'))) {
    if (!e.isDirectory()) continue;
    const rel = `.claude/skills/${e.name}/SKILL.md`;
    if (!isFile(path.join(root, rel))) { out.push(`${rel} is missing`); continue; }
    const fm = frontmatter(read(path.join(root, rel)));
    if (!fm) out.push(`${rel} has no frontmatter`);
    else if (fm.__stray) out.push(`${rel}: frontmatter is not closed properly (stray line "${fm.__stray}")`);
    else for (const key of ['name', 'description']) if (!fm[key]) out.push(`${rel}: frontmatter has no ${key}`);
  }
  return out;
}

// g. CLAUDE.md is loaded into every session, so it has a budget in lines and in characters.
export function checkClaudeMdBudget(root) {
  const file = path.join(root, 'CLAUDE.md');
  if (!isFile(file)) return ['CLAUDE.md is missing'];
  const text = read(file);
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  const chars = [...text].length;
  const out = [];
  if (lines > CLAUDE_MD_MAX_LINES) out.push(`CLAUDE.md has ${lines} lines (limit ${CLAUDE_MD_MAX_LINES})`);
  if (chars > CLAUDE_MD_MAX_CHARS) out.push(`CLAUDE.md has ${chars} characters (limit ${CLAUDE_MD_MAX_CHARS})`);
  return out;
}

// h. One shared budget for all rule files (subfolders included, so a subfolder is not a way around it).
export function checkRulesBudget(root) {
  const files = walk(path.join(root, '.claude', 'rules')).filter((f) => f.endsWith('.md'));
  const chars = files.reduce((n, f) => n + [...read(f)].length, 0);
  return chars > RULES_MAX_CHARS ? [`.claude/rules holds ${chars} characters in ${files.length} file(s) (limit ${RULES_MAX_CHARS})`] : [];
}

// i. Nothing still points at machinery that no longer exists. Tests and probe samples may name it.
export function checkRemovedMachinery(root) {
  const files = walk(path.join(root, '.claude')).filter((f) => !isTest(f) && !/samples\.json$/.test(path.basename(f)));
  if (isFile(path.join(root, 'CLAUDE.md'))) files.push(path.join(root, 'CLAUDE.md'));
  const out = [];
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel === SELF_REL) continue;
    const text = read(file).toLowerCase();
    const hits = REMOVED.filter((name) => text.includes(name.toLowerCase()));
    if (hits.length) out.push(`${rel} mentions ${hits.map((h) => `"${h}"`).join(', ')}`);
  }
  return out;
}

// j. Local state stays out of the repository.
export function checkGitignore(root) {
  const file = path.join(root, '.gitignore');
  if (!isFile(file)) return ['.gitignore is missing'];
  const lines = read(file).split('\n').map((l) => l.trim());
  return GITIGNORE_LINES.filter((l) => !lines.includes(l)).map((l) => `.gitignore lacks the line ${l}`);
}

export const CHECKS = [
  ['settings', checkSettings],
  ['wiring-exists', checkWiringExists],
  ['wiring-complete', checkWiringComplete],
  ['requires', checkRequires],
  ['switch-commands', checkSwitchCommands],
  ['skills', checkSkills],
  ['claude-md-budget', checkClaudeMdBudget],
  ['rules-budget', checkRulesBudget],
  ['removed-machinery', checkRemovedMachinery],
  ['gitignore', checkGitignore],
];

// A check that throws is a failure: a crash must never read as a pass.
export function runChecks(root) {
  return CHECKS.map(([name, check]) => {
    try { return { name, reasons: check(root) }; } catch (e) { return { name, reasons: [`the check crashed (${e.message})`] }; }
  });
}

export function main(argv, print = console.log) {
  if (argv.length && (argv.length !== 2 || argv[0] !== '--root')) {
    console.error('usage: node .claude/scripts/validate.mjs [--root <dir>]');
    return 1;
  }
  const results = runChecks(argv.length ? path.resolve(argv[1]) : DEFAULT_ROOT);
  for (const { name, reasons } of results) print(reasons.length ? `FAIL ${name}: ${reasons.join('; ')}` : `PASS ${name}`);
  const failed = results.some((r) => r.reasons.length > 0);
  print(`VERDICT: ${failed ? 'FAIL' : 'PASS'}`);
  return failed ? 1 : 0;
}

// Run the CLI only when this file is the script node was started with (not when it is imported).
let direct = false;
try { direct = fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF); } catch { /* no script path: imported */ }
if (direct) process.exitCode = main(process.argv.slice(2));
