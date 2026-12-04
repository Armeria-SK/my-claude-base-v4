// node --test .claude/scripts/validate.test.mjs
// Mutation test for validate.mjs: one fixture tree passes, and for each check a copy with one thing
// broken must fail on exactly that check. A validator that cannot fail proves nothing.
// Fixtures are built under <repo>/tmp/ (never the OS temp folder) and removed afterwards; the live
// checkout is never mutated, so a killed run cannot leave the harness unwired.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
import { test, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main, frontmatter } from './validate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(HERE, 'validate.mjs');
const SCRIPT_REL = path.join('.claude', 'scripts', 'validate.mjs');

// Written out here, not imported: dropping a check or a name from validate.mjs must turn a test red.
const CHECK_NAMES = ['settings', 'wiring-exists', 'wiring-complete', 'requires', 'switch-commands', 'skills', 'claude-md-budget', 'rules-budget', 'removed-machinery', 'gitignore'];
const IGNORED = ['.claude/logs/', '/tmp/', '/plans/', '/dev/', '.claude/env-copy.json', '.claude/auto-merge.json'];
const REMOVED = ['fable-mode', 'enforce-model-tier', 'quality-loop', 'CLAUDE.md §', 'planner-deep', 'reviewer-deep', 'lessons-archive', 'deviations.md', 'tasks/todo', 'LATEST SESSION REPORT'];

const roots = [];
const cleanup = () => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); };
after(cleanup);
process.on('exit', cleanup);

const SETTINGS = '.claude/settings.json';
const hook = (file) => ({ type: 'command', command: `node "$CLAUDE_PROJECT_DIR/.claude/hooks/${file}"` });
const settings = () => ({
  hooks: {
    SessionStart: [{ matcher: '', hooks: [hook('session-start.js')] }],
    PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/guard.js" observe' }] }],
  },
  statusLine: { type: 'command', command: 'bash "$CLAUDE_PROJECT_DIR/.claude/scripts/statusline-command.sh"' },
});
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const command = (name) => `---\ndescription: owner switch\ndisable-model-invocation: true\n---\n\n# ${name}\n`;

// A small harness that passes every check: relative path -> file text.
const base = () => ({
  [SETTINGS]: json(settings()),
  '.claude/hooks/session-start.js': "const util = require('./lib/util');\n",
  '.claude/hooks/guard.js': "// usage: require('./lib/only-in-a-comment')\nconst util = require('./lib/util.js');\n",
  '.claude/hooks/lib/util.js': 'module.exports = {};\n',
  // Tests and probe samples are outside the requires and removed-machinery scans.
  '.claude/hooks/lib/util.test.js': "require('./no-such-file');\n// fable-mode\n",
  '.claude/hooks/lib/probes.samples.json': '[{ "name": "quality-loop" }]\n',
  '.claude/scripts/statusline-command.sh': 'cat\n',
  '.claude/scripts/helper.mjs': 'export const x = 1;\n',
  '.claude/scripts/tool.mjs': "import fs from 'node:fs';\nimport { createRequire } from 'node:module';\nimport { x } from './helper.mjs';\nconst util = createRequire(import.meta.url)('../hooks/lib/util.js');\n",
  // The real script names the removed machinery itself and must be exempt from its own scan.
  '.claude/scripts/validate.mjs': fs.readFileSync(SCRIPT, 'utf8'),
  '.claude/commands/env-copy.md': command('Env copy'),
  '.claude/commands/auto-merge.md': command('Auto merge'),
  '.claude/skills/demo/SKILL.md': '---\nname: demo\ndescription: >\n  A folded description\n  on two lines.\nuser-invocable: true\n---\n\n# Demo\n',
  '.claude/rules/ci.md': '---\npaths:\n  - "**/.github/workflows/*.yml"\n---\nCI conventions.\n',
  'CLAUDE.md': '# Harness\n\nShort.\n',
  '.gitignore': `${IGNORED.join('\n')}\n`,
});

let count = 0;
function fixture(mutate = () => {}) {
  const files = base();
  mutate(files);
  const root = path.join(REPO, 'tmp', `test-validate-${process.pid}-${++count}`);
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

// Replace text in a fixture file; fails when the pattern no longer matches, so a mutation cannot turn into a no-op.
function edit(files, rel, from, to) {
  assert.ok(files[rel].includes(from), `mutation pattern ${JSON.stringify(from)} not found in ${rel}: update this test`);
  files[rel] = files[rel].replace(from, to);
}
const editSettings = (files, change) => { const s = settings(); change(s); files[SETTINGS] = json(s); };

function run(root) {
  const lines = [];
  const code = main(['--root', root], (line) => lines.push(line));
  return { code, lines, failed: lines.filter((l) => l.startsWith('FAIL ')).map((l) => l.slice(5, l.indexOf(':'))) };
}

test('the base fixture passes every check', () => {
  const { code, lines } = run(fixture());
  assert.deepStrictEqual(lines, [...CHECK_NAMES.map((name) => `PASS ${name}`), 'VERDICT: PASS']);
  assert.strictEqual(code, 0);
});

test('the budgets are inclusive: 80 lines and 6,000 characters pass', () => {
  const { code, lines } = run(fixture((f) => {
    f['CLAUDE.md'] = `${'x'.repeat(74)}\n`.repeat(80);
    f['.claude/rules/sub/more.md'] = 'x'.repeat(6000 - f['.claude/rules/ci.md'].length);
  }));
  assert.strictEqual(code, 0, lines.join('\n'));
});

const UNREADABLE = ['wiring-exists', 'wiring-complete'];
// [check, what is broken, mutation, expected reason, other checks that cannot see their input either]
const cases = [
  ['settings', 'settings.json is not JSON', (f) => { f[SETTINGS] = '{ "hooks": '; }, /not valid JSON/, UNREADABLE],
  ['settings', 'settings.json is missing', (f) => { delete f[SETTINGS]; }, /settings\.json is missing/, UNREADABLE],

  ['wiring-exists', 'the statusLine script is missing', (f) => { delete f['.claude/scripts/statusline-command.sh']; }, /\.claude\/scripts\/statusline-command\.sh is wired .* missing/],
  ['wiring-exists', 'a hook command names a missing file', (f) => editSettings(f, (s) => {
    s.hooks.Stop = [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/ghost.js"' }] }];
  }), /\.claude\/hooks\/ghost\.js is wired .* missing/],
  ['wiring-exists', 'nothing is wired and no hook file exists (would pass by seeing nothing)', (f) => {
    editSettings(f, (s) => { delete s.hooks; });
    delete f['.claude/hooks/session-start.js'];
    delete f['.claude/hooks/guard.js'];
  }, /no hook command references/],

  ['wiring-complete', 'a hook file that settings.json does not wire', (f) => { f['.claude/hooks/orphan.js'] = '// dead\n'; }, /\.claude\/hooks\/orphan\.js is not referenced/],
  ['wiring-complete', 'a hook wired without $CLAUDE_PROJECT_DIR', (f) => editSettings(f, (s) => {
    s.hooks.PreToolUse[0].hooks[0].command = 'node .claude/hooks/guard.js';
  }), /\.claude\/hooks\/guard\.js is not referenced/],

  ['requires', 'a hook requires a missing lib file', (f) => edit(f, '.claude/hooks/session-start.js', './lib/util', './lib/gone'), /session-start\.js loads \.\/lib\/gone/],
  ['requires', 'a lib file requires a missing file', (f) => { f['.claude/hooks/lib/util.js'] = 'module.exports = require("./gone.js");\n'; }, /hooks\/lib\/util\.js loads \.\/gone\.js/],
  ['requires', 'a script imports a missing module', (f) => edit(f, '.claude/scripts/tool.mjs', './helper.mjs', './gone.mjs'), /scripts\/tool\.mjs loads \.\/gone\.mjs/],
  ['requires', 'an import without its extension (node adds .js for require only)', (f) => edit(f, '.claude/scripts/tool.mjs', './helper.mjs', '../hooks/lib/util'), /scripts\/tool\.mjs loads \.\.\/hooks\/lib\/util,/],
  ['requires', 'a createRequire target is missing', (f) => edit(f, '.claude/scripts/tool.mjs', '../hooks/lib/util.js', '../hooks/lib/gone.js'), /tool\.mjs loads \.\.\/hooks\/lib\/gone\.js/],

  ['switch-commands', 'env-copy loses disable-model-invocation', (f) => edit(f, '.claude/commands/env-copy.md', 'disable-model-invocation: true\n', ''), /env-copy\.md must carry/],
  ['switch-commands', 'auto-merge sets it to false', (f) => edit(f, '.claude/commands/auto-merge.md', 'invocation: true', 'invocation: false'), /auto-merge\.md must carry/],
  ['switch-commands', 'auto-merge.md is missing', (f) => { delete f['.claude/commands/auto-merge.md']; }, /auto-merge\.md is missing/],

  ['skills', 'no description', (f) => edit(f, '.claude/skills/demo/SKILL.md', 'description: >\n  A folded description\n  on two lines.\n', ''), /demo\/SKILL\.md: frontmatter has no description/],
  ['skills', 'an empty folded description', (f) => edit(f, '.claude/skills/demo/SKILL.md', '  A folded description\n  on two lines.\n', ''), /frontmatter has no description/],
  ['skills', 'no name', (f) => edit(f, '.claude/skills/demo/SKILL.md', 'name: demo\n', ''), /frontmatter has no name/],
  ['skills', 'no frontmatter', (f) => { f['.claude/skills/demo/SKILL.md'] = '# Demo\n'; }, /demo\/SKILL\.md has no frontmatter/],
  ['skills', 'a skill folder without SKILL.md', (f) => { f['.claude/skills/empty/notes.md'] = 'notes\n'; }, /skills\/empty\/SKILL\.md is missing/],
  ['skills', 'the closing --- glued to a heading', (f) => edit(f, '.claude/skills/demo/SKILL.md', '---\n\n# Demo\n', '---# Demo\n\nBody text.\n\n---\n'), /not closed properly/],

  ['claude-md-budget', '81 short lines', (f) => { f['CLAUDE.md'] = 'x\n'.repeat(81); }, /81 lines \(limit 80\)/],
  ['claude-md-budget', '6,001 characters on 4 lines (the case a line cap misses)', (f) => { f['CLAUDE.md'] = `${'x'.repeat(1999)}\n`.repeat(3) + 'y'; }, /6001 characters \(limit 6000\)/],
  ['claude-md-budget', 'CLAUDE.md is missing', (f) => { delete f['CLAUDE.md']; }, /CLAUDE\.md is missing/],

  ['rules-budget', '6,001 characters across two rule files, one in a subfolder', (f) => {
    f['.claude/rules/sub/more.md'] = 'x'.repeat(6001 - f['.claude/rules/ci.md'].length);
  }, /6001 characters in 2 file\(s\) \(limit 6000\)/],

  ...REMOVED.map((name, i) => {
    const rel = ['CLAUDE.md', '.claude/commands/env-copy.md', '.claude/hooks/guard.js', '.claude/skills/demo/SKILL.md'][i % 4];
    return ['removed-machinery', `${rel} mentions ${name}`, (f) => { f[rel] += `// see ${name}\n`; }, new RegExp(`${rel.replaceAll('.', '\\.')} mentions "${name.replaceAll('.', '\\.')}"`)];
  }),
  ['removed-machinery', 'a removed name in another letter case', (f) => { f['.claude/rules/ci.md'] += 'Run the Quality-Loop first.\n'; }, /rules\/ci\.md mentions "quality-loop"/],

  ...IGNORED.map((line) => ['gitignore', `.gitignore loses ${line}`, (f) => edit(f, '.gitignore', `${line}\n`, ''), new RegExp(`lacks the line ${line.replaceAll('.', '\\.')}$`)]),
  ['gitignore', '.gitignore is missing', (f) => { delete f['.gitignore']; }, /\.gitignore is missing/],
];

for (const [check, what, mutate, reason, others = []] of cases) {
  test(`${check} fails: ${what}`, () => {
    const { code, lines, failed } = run(fixture(mutate));
    assert.strictEqual(code, 1, lines.join('\n'));
    assert.deepStrictEqual(failed, CHECK_NAMES.filter((name) => name === check || others.includes(name)), lines.join('\n'));
    assert.match(lines.find((l) => l.startsWith(`FAIL ${check}: `)), reason);
    for (const other of others) assert.match(lines.find((l) => l.startsWith(`FAIL ${other}: `)), /settings\.json is unreadable/);
    assert.strictEqual(lines.at(-1), 'VERDICT: FAIL');
  });
}

test('every check has at least one failing fixture', () => {
  assert.deepStrictEqual(CHECK_NAMES.filter((name) => !cases.some(([check]) => check === name)), []);
});

const cli = (script, args = []) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: REPO });

test('CLI: --root <fixture> prints one line per check and a verdict; exit 0 on pass, 1 on fail', () => {
  const pass = cli(SCRIPT, ['--root', fixture()]);
  assert.strictEqual(pass.stdout, [...CHECK_NAMES.map((name) => `PASS ${name}`), 'VERDICT: PASS', ''].join('\n'));
  assert.strictEqual(pass.status, 0, pass.stderr);

  const fail = cli(SCRIPT, ['--root', fixture((f) => edit(f, '.gitignore', '/tmp/\n', ''))]);
  assert.match(fail.stdout, /^FAIL gitignore: \.gitignore lacks the line \/tmp\/$/m);
  assert.match(fail.stdout, /\nVERDICT: FAIL\n$/);
  assert.strictEqual(fail.status, 1, fail.stderr);
});

test('CLI: without --root the script checks the tree it lives in', () => {
  const pass = cli(path.join(fixture(), SCRIPT_REL));
  assert.match(pass.stdout, /\nVERDICT: PASS\n$/);
  assert.strictEqual(pass.status, 0, pass.stderr);

  const fail = cli(path.join(fixture((f) => { delete f['CLAUDE.md']; }), SCRIPT_REL));
  assert.match(fail.stdout, /^FAIL claude-md-budget: CLAUDE\.md is missing$/m);
  assert.strictEqual(fail.status, 1, fail.stderr);
});

test('CLI: unknown arguments are an error, not a run against the default root', () => {
  for (const args of [['--root'], ['--rot', 'x'], ['extra']]) {
    const r = cli(SCRIPT, args);
    assert.strictEqual(r.status, 1, args.join(' '));
    assert.match(r.stderr, /^usage: /);
    assert.strictEqual(r.stdout, '');
  }
});

test('frontmatter: folded and literal blocks, quotes, lists; null without a leading block', () => {
  assert.strictEqual(frontmatter('# Title\n\n---\nname: x\n---\n'), null);
  assert.strictEqual(frontmatter('---\nname: x\n'), null);
  const fm = frontmatter('---\nname: "demo"\ndescription: |-\n  line one\n  line two\npaths:\n  - "a/*.yml"\nflag: true\n---\nbody\n');
  assert.deepStrictEqual(fm, { name: 'demo', description: 'line one line two', paths: '- "a/*.yml"', flag: 'true' });
  assert.strictEqual(frontmatter('---\nname: x\ndescription: >\nnext: y\n---\n').description, '');
});
