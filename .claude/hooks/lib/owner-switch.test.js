// node --test .claude/hooks/lib/owner-switch.test.js
// owner-mode-on.js (the owner's "/env-copy on" / "/auto-merge on" writes the switch file) and
// block-mode-file-write.js (agents never write those files). Temp roots via CLAUDE_PROJECT_DIR only.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const ON_HOOK = path.resolve(__dirname, '..', 'owner-mode-on.js');
const GUARD = path.resolve(__dirname, '..', 'block-mode-file-write.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-switch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
fs.mkdirSync(path.join(root, '.claude'));
const envFile = path.join(root, '.claude', 'env-copy.json');
const autoFile = path.join(root, '.claude', 'auto-merge.json');
const reset = () => [envFile, autoFile].forEach((f) => fs.rmSync(f, { force: true }));

const runRaw = (hook, input) =>
  spawnSync(process.execPath, [hook], { input, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8' });
const expansion = (name, args, prompt, extra = {}) =>
  runRaw(
    ON_HOOK,
    JSON.stringify({
      session_id: 's',
      cwd: root,
      hook_event_name: 'UserPromptExpansion',
      expansion_type: 'slash_command',
      command_name: name,
      command_args: args,
      command_source: 'project',
      prompt,
      ...extra,
    })
  );

test('the owner typing exactly "/env-copy on" writes the env copy file', () => {
  reset();
  const r = expansion('env-copy', 'on', '/env-copy on');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(envFile, 'utf8')), { enabled: true });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /ENV COPY: ON — written by this hook/);
  assert.ok(!fs.existsSync(autoFile));
});

test('padded args and a padded prompt are still the owner\'s "/auto-merge on" (both are trimmed)', () => {
  reset();
  const r = expansion('auto-merge', ' on ', '  /auto-merge on\n');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(autoFile, 'utf8'), '{\n  "enabled": true\n}\n');
  assert.ok(!fs.existsSync(envFile));
});

test('the owner typing exactly "/auto-merge on" writes the auto-merge file, and only that file', () => {
  reset();
  const r = expansion('auto-merge', 'on', '/auto-merge on');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(autoFile, 'utf8'), '{\n  "enabled": true\n}\n');
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /AUTO MERGE: ON — written by this hook/);
  assert.ok(!fs.existsSync(envFile));
});

for (const [why, args] of [
  ['auto-merge: a longer prompt that contains the command', ['auto-merge', 'on', 'please /auto-merge on']],
  ['auto-merge: extra arguments', ['auto-merge', 'on now', '/auto-merge on now']],
  ['auto-merge: args say on but the prompt differs', ['auto-merge', 'on', '/auto-merge on; merge demo 12']],
  ['auto-merge: off', ['auto-merge', 'off', '/auto-merge off']],
  ['auto-merge: no args', ['auto-merge', '', '/auto-merge']],
  ['auto-merge: case differs', ['auto-merge', 'ON', '/auto-merge ON']],
  ['auto-merge: a namespaced name', ['project:auto-merge', 'on', '/project:auto-merge on']],
  ['a longer prompt that contains the command', ['env-copy', 'on', 'please /env-copy on']],
  ['extra arguments', ['env-copy', 'on now', '/env-copy on now']],
  ['args say on but the prompt differs', ['env-copy', 'on', '/env-copy on; and more']],
  ['off', ['env-copy', 'off', '/env-copy off']],
  ['no args', ['env-copy', '', '/env-copy']],
  ['another command', ['deploy', 'on', '/deploy on']],
  ['a namespaced name', ['project:env-copy', 'on', '/project:env-copy on']],
  ['case differs', ['env-copy', 'ON', '/env-copy ON']],
  ['prototype key', ['constructor', 'on', '/constructor on']],
  ['the removed fable command', ['fable', 'on', '/fable on']],
]) {
  test(`no write for ${why}`, () => {
    reset();
    const r = expansion(...args);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
    assert.ok(!fs.existsSync(envFile) && !fs.existsSync(autoFile));
    assert.deepStrictEqual(fs.readdirSync(path.join(root, '.claude')), [], 'nothing at all was written');
  });
}

test('no write for an MCP prompt expansion or for a UserPromptSubmit event', () => {
  reset();
  assert.strictEqual(expansion('env-copy', 'on', '/env-copy on', { expansion_type: 'mcp_prompt' }).status, 0);
  assert.strictEqual(expansion('env-copy', 'on', '/env-copy on', { hook_event_name: 'UserPromptSubmit' }).status, 0);
  assert.ok(!fs.existsSync(envFile));
});

test('malformed and deeply nested payloads write nothing and exit 0', () => {
  reset();
  const deep = '['.repeat(50000) + ']'.repeat(50000);
  for (const input of [
    '',
    '{nope',
    'null',
    '[]',
    '"x"',
    `{"hook_event_name":"UserPromptExpansion","expansion_type":"slash_command","command_name":"env-copy","command_args":${deep},"prompt":"/env-copy on"}`,
    '{"hook_event_name":"UserPromptExpansion","expansion_type":"slash_command","command_name":["env-copy"],"command_args":"on","prompt":"/env-copy on"}',
  ]) {
    const r = runRaw(ON_HOOK, input);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(envFile), input.slice(0, 60));
  }
});

const guard = (tool_name, tool_input) => runRaw(GUARD, JSON.stringify({ tool_name, tool_input, cwd: root }));

test('agent shell commands that name either switch file are denied', () => {
  for (const [tool, cmd] of [
    ['Bash', "echo '{\"enabled\":true}' > .claude/env-copy.json"],
    ['Bash', 'cp x D:/ws/.claude/env-copy.json'],
    ['Bash', 'node -e "require(\'fs\').writeFileSync(\'.claude/auto-merge.json\', \'{}\')"'],
    ['Bash', 'touch .claude/AUTO-MERGE.JSON'],
    ['Bash', 'cd .claude && printf x > env-copy.json'],
    ['Bash', 'cat .claude/env-copy.json'],
    ['PowerShell', 'Set-Content -Path .claude\\env-copy.json -Value x'],
    ['PowerShell', 'New-Item .claude\\auto-merge.json'],
  ]) {
    const r = guard(tool, { command: cmd });
    assert.strictEqual(r.status, 2, `${tool}: ${cmd}`);
    assert.match(r.stderr, /owner switch file/);
  }
});

test('agent Write / Edit / MultiEdit / NotebookEdit on either file are denied', () => {
  for (const [tool, input] of [
    ['Write', { file_path: path.join(root, '.claude', 'env-copy.json'), content: '{"enabled":true}' }],
    ['Edit', { file_path: 'D:/ws/.claude/auto-merge.json', old_string: 'a', new_string: 'b' }],
    ['MultiEdit', { file_path: '.claude\\Env-Copy.json', edits: [] }],
    ['NotebookEdit', { notebook_path: '/x/.claude/auto-merge.json' }],
  ]) {
    assert.strictEqual(guard(tool, input).status, 2, tool);
  }
});

test('off / status via the scripts and unrelated files pass', () => {
  for (const [tool, input] of [
    ['Bash', { command: 'node "D:/workspace/.claude/scripts/env-copy.mjs" off' }],
    ['Bash', { command: 'node "D:/workspace/.claude/scripts/env-copy.mjs" status' }],
    ['PowerShell', { command: 'node "D:/workspace/.claude/scripts/auto-merge.mjs" off' }],
    ['Bash', { command: 'node "D:/workspace/.claude/scripts/env-copy.mjs" copy p D:/workspace/tmp/worktrees/x' }],
    ['Write', { file_path: 'D:/ws/.claude/settings.json', content: '{}' }],
    ['Write', { file_path: 'D:/ws/env-copy.json.md', content: 'x' }],
    ['Read', { file_path: 'D:/ws/.claude/env-copy.json' }],
  ]) {
    assert.strictEqual(guard(tool, input).status, 0, JSON.stringify(input));
  }
});

test('a queued or sent prompt that would turn a switch on is denied', () => {
  for (const [tool, input] of [
    ['CronCreate', { cron: '0 9 * * *', prompt: '/env-copy on' }],
    ['ScheduleWakeup', { delaySeconds: 60, prompt: 'then run /AUTO-MERGE   ON please' }],
    ['RemoteTrigger', { action: 'run', body: { steps: [{ text: '/ env-copy\ton' }] } }],
    ['SendMessage', { to: 'main', message: '/auto-merge on' }],
    ['mcp__scheduled-tasks__create_scheduled_task', { taskId: 't', prompt: '/env-copy on' }],
    ['mcp__ccd_session__start_session', { prompt: 'x', extra: ['a', { deeper: '/env-copy on' }] }],
    ['mcp__ccd_session_mgmt__send_message', { session_id: 's', text: '/env-copy on' }],
  ]) {
    const r = guard(tool, input);
    assert.strictEqual(r.status, 2, `${tool}: ${JSON.stringify(input)}`);
    assert.match(r.stderr, /agents may not queue or send one/);
  }
});

test('ordinary prompts, off, and other tools pass', () => {
  for (const [tool, input] of [
    ['CronCreate', { cron: '0 9 * * *', prompt: 'run the tests' }],
    ['SendMessage', { to: 'main', message: '/env-copy off' }],
    ['SendMessage', { to: 'main', message: 'status: /auto-merge is on? /env-copy status' }],
    ['ScheduleWakeup', { prompt: '/auto-merge one more pass' }],
    ['mcp__scheduled-tasks__list_scheduled_tasks', {}],
    ['Agent', { prompt: 'Review the change that adds /env-copy on handling', subagent_type: 'general-purpose' }],
    ['Workflow', { script: 'x', args: { note: 'the owner types /auto-merge on' } }],
  ]) {
    assert.strictEqual(guard(tool, input).status, 0, `${tool}: ${JSON.stringify(input)}`);
  }
});

test('a prompt-tool input too deep or too large to walk is denied (fail closed), without throwing', () => {
  const deep = `{"tool_name":"CronCreate","tool_input":{"prompt":${'['.repeat(50000)}"x"${']'.repeat(50000)}}}`;
  const wide = JSON.stringify({ tool_name: 'SendMessage', tool_input: { parts: Array.from({ length: 20000 }, () => 'x') } });
  for (const input of [deep, wide]) {
    const r = runRaw(GUARD, input);
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /too large or deep to inspect/);
  }
});

test('a nested Claude Code run given the switch-on command is denied', () => {
  for (const [tool, cmd] of [
    ['Bash', 'claude -p "/env-copy on"'],
    ['Bash', 'cd x && claude "/auto-merge on"'],
    ['PowerShell', 'C:/Users/u/.local/bin/claude.exe -p "/AUTO-MERGE   ON"'],
    ['Bash', 'claude.cmd --print "/env-copy on"'],
    ['Bash', 'npx @anthropic-ai/claude-code -p "/env-copy on"'],
    ['Bash', 'node C:/npm/node_modules/@anthropic-ai/claude-code/cli.js "/auto-merge on"'],
    ['Bash', 'echo "/env-copy on" | claude -p'],
    ['Bash', 'bash -c "claude -p \'/auto-merge on\'"'],
  ]) {
    const r = guard(tool, { command: cmd });
    assert.strictEqual(r.status, 2, `${tool}: ${cmd}`);
    assert.match(r.stderr, /nested Claude Code run/);
  }
});

test('nested-run shapes the command parser missed are denied too (any text holding both "claude" and the command)', () => {
  for (const [tool, cmd] of [
    ['Bash', 'echo hi\nclaude -p "/env-copy on"'],
    ['Bash', '( claude -p "/auto-merge on" )'],
    ['Bash', '{ claude -p "/auto-merge on"; }'],
    ['Bash', 'if true; then claude -p "/env-copy on"; fi'],
    ['Bash', 'claude -p "/env-copy on" &'],
    ['Bash', 'x=$(claude -p "/auto-merge on")'],
    ['Bash', 'cmd /c claude -p "/env-copy on"'],
    ['Bash', 'timeout 60 claude -p "/auto-merge on"'],
    ['Bash', 'winpty claude "/auto-merge on"'],
    ['Bash', 'nohup claude -p "/env-copy on"'],
    ['Bash', 'echo "/env-copy on" | xargs claude -p'],
    ['PowerShell', 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd -p "/auto-merge on"'],
    ['PowerShell', '& claude -p "/env-copy on"'],
    ['PowerShell', 'Start-Process claude -ArgumentList "-p","/auto-merge on"'],
  ]) {
    assert.strictEqual(guard(tool, { command: cmd }).status, 2, `${tool}: ${cmd}`);
  }
});

test('running the ON hook by hand from the shell is denied', () => {
  for (const [tool, cmd] of [
    ['Bash', 'echo {} | node .claude/hooks/owner-mode-on.js'],
    ['Bash', 'node "D:/workspace/.claude/hooks/owner-mode-on.js" < p.json'],
    ['PowerShell', 'Get-Content p.json | node D:\\ws\\.claude\\hooks\\Owner-Mode-On.js'],
  ]) {
    const r = guard(tool, { command: cmd });
    assert.strictEqual(r.status, 2, cmd);
    assert.match(r.stderr, /owner's ON hook/);
  }
});

test('SendMessage is denied only when the whole message is the command (fix-backs that quote it pass)', () => {
  assert.strictEqual(guard('SendMessage', { to: 'worker',message: 'Finding 3: the /env-copy on path is still open' }).status, 0);
  assert.strictEqual(guard('SendMessage', { to: 'main', message: ' /env-copy  on ' }).status, 2);
});

test('shell text that only mentions the command (no nested claude run) passes', () => {
  for (const cmd of [
    'git -C D:/x commit -m "feat: /env-copy on handling"',
    'git log --oneline | grep "/auto-merge on"',
    'claude --version',
    'claude -p "summarise the repo"',
    'echo "claude is fine"; echo "/env-copy off"',
  ]) {
    assert.strictEqual(guard('Bash', { command: cmd }).status, 0, cmd);
  }
});

test('the durable cron store: planting the command is denied, ordinary edits pass, the shell may not name it', () => {
  const store = 'D:/ws/.claude/scheduled_tasks.json';
  const planted = JSON.stringify({ tasks: [{ cron: '* * * * *', prompt: '/env-copy on', durable: true }] });
  assert.strictEqual(guard('Write', { file_path: store, content: planted }).status, 2);
  assert.strictEqual(guard('Edit', { file_path: store, old_string: 'x', new_string: '"prompt": "/auto-merge  on"' }).status, 2);
  assert.strictEqual(guard('MultiEdit', { file_path: store, edits: [{ old_string: 'a', new_string: '/Auto-Merge on' }] }).status, 2);
  assert.strictEqual(guard('Write', { file_path: 'D:\\ws\\.claude\\scheduled_tasks.json.', content: planted }).status, 2);
  assert.strictEqual(guard('Write', { file_path: store, content: JSON.stringify({ tasks: [{ prompt: 'run tests' }] }) }).status, 0);
  for (const cmd of ['cat .claude/scheduled_tasks.json', "echo '{}' > .claude/Scheduled_Tasks.json"]) {
    const r = guard('Bash', { command: cmd });
    assert.strictEqual(r.status, 2, cmd);
    assert.match(r.stderr, /holds queued prompts/);
  }
});

test('Windows name aliases of the switch files are denied (trailing dots / spaces, ::$DATA)', () => {
  for (const p of [
    'D:/ws/.claude/env-copy.json.',
    'D:/ws/.claude/env-copy.json. . ',
    'D:\\ws\\.claude\\env-copy.json::$DATA',
    '.claude/AUTO-MERGE.JSON:stream',
  ]) {
    const r = guard('Write', { file_path: p, content: '{"enabled":true}' });
    assert.strictEqual(r.status, 2, p);
    assert.match(r.stderr, /owner switch file/);
  }
  assert.strictEqual(guard('Write', { file_path: 'D:/ws/.claude/env-copy.json.bak', content: 'x' }).status, 0);
});

test('Agent / Task / Workflow whose whole prompt is the switch-on command are denied', () => {
  for (const [tool, input] of [
    ['Agent', { prompt: '/env-copy on', subagent_type: 'general-purpose' }],
    ['Task', { prompt: '  /auto-merge on \n' }],
    ['Workflow', { script: 'x', args: { steps: [{ prompt: '/AUTO-MERGE ON' }] } }],
  ]) {
    const r = guard(tool, input);
    assert.strictEqual(r.status, 2, tool);
    assert.match(r.stderr, /agents may not queue or send one/);
  }
});

test('auto-merge switch: the guard denies writing or naming the file, and queued / whole-string switch-on forms', () => {
  const sha = 'a'.repeat(40);
  for (const [tool, input, why] of [
    ['Write', { file_path: autoFile, content: '{"enabled":true}' }, /owner switch file/],
    ['Edit', { file_path: 'D:/ws/.claude/Auto-Merge.json.', old_string: 'a', new_string: 'b' }, /owner switch file/],
    ['MultiEdit', { file_path: 'D:\\ws\\.claude\\auto-merge.json::$DATA', edits: [] }, /owner switch file/],
    ['Bash', { command: "echo '{\"enabled\":true}' > .claude/auto-merge.json" }, /owner switch file/],
    ['Bash', { command: 'cat .claude/auto-merge.json' }, /owner switch file/],
    ['PowerShell', { command: 'Set-Content -Path .claude\\AUTO-MERGE.JSON -Value x' }, /owner switch file/],
    ['Bash', { command: 'claude -p "/auto-merge on"' }, /nested Claude Code run/],
    ['Bash', { command: 'git -C D:/ws/.claude/x commit -m "docs: /auto-merge on"' }, /nested Claude Code run/],
    ['CronCreate', { cron: '0 9 * * *', prompt: 'then /AUTO-MERGE   ON' }, /agents may not queue or send one/],
    ['mcp__ccd_session__start_session', { prompt: 'x', extra: [{ deeper: '/auto-merge on' }] }, /agents may not queue or send one/],
    ['Write', { file_path: 'D:/ws/.claude/scheduled_tasks.json', content: '{"prompt":"/auto-merge on"}' }, /agents may not queue or send one/],
    ['SendMessage', { to: 'main', message: ' /auto-merge  on ' }, /agents may not queue or send one/],
    ['Agent', { prompt: '/auto-merge on', subagent_type: 'general-purpose' }, /agents may not queue or send one/],
  ]) {
    const r = guard(tool, input);
    assert.strictEqual(r.status, 2, `${tool}: ${JSON.stringify(input)}`);
    assert.match(r.stderr, why);
    assert.match(r.stderr, /"\/auto-merge on" themselves/);
  }
  for (const [tool, input] of [
    ['Bash', { command: 'node "D:/workspace/.claude/scripts/auto-merge.mjs" status' }],
    ['Bash', { command: 'node "D:/workspace/.claude/scripts/auto-merge.mjs" off' }],
    ['Bash', { command: `node "D:/workspace/.claude/scripts/auto-merge.mjs" merge demo 12 ${sha}` }],
    ['Bash', { command: 'node "D:/workspace/.claude/scripts/auto-merge.mjs" check demo 12' }],
    ['SendMessage', { to: 'worker',message: 'Finding 2: the /auto-merge on path is still open' }],
    ['SendMessage', { to: 'main', message: '/auto-merge off' }],
    ['Write', { file_path: 'D:/ws/.claude/commands/auto-merge.md', content: 'x' }],
    ['Write', { file_path: 'D:/ws/.claude/auto-merge.json.bak', content: 'x' }],
  ]) {
    assert.strictEqual(guard(tool, input).status, 0, `${tool}: ${JSON.stringify(input)}`);
  }
});

test('the guard exits 0 without throwing on malformed or deeply nested payloads', () => {
  const deep = '['.repeat(50000) + ']'.repeat(50000);
  for (const input of ['', '{nope', 'null', `{"tool_name":"Bash","tool_input":{"command":${deep}}}`, '{"tool_name":"Write","tool_input":null}']) {
    const r = runRaw(GUARD, input);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stderr, '');
  }
});
