// Tests for ask-before-fable.js: a helper agent on Fable needs the owner's yes.
// Fixtures live under <repo>/tmp/ (never the OS temp directory) and are removed afterwards.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'ask-before-fable.js');
const { judge, sessionModel } = require('../ask-before-fable.js');

const REPO = path.resolve(__dirname, '..', '..', '..');
const FIX = path.join(REPO, 'tmp', 'test-ask-fable-' + process.pid);
fs.mkdirSync(path.join(FIX, '.claude', 'workflows'), { recursive: true });
test.after(() => {
  fs.rmSync(FIX, { recursive: true, force: true });
  try {
    fs.rmdirSync(path.join(REPO, 'tmp'));
  } catch {}
});

function transcript(name, models) {
  const file = path.join(FIX, name);
  const lines = models.map((m) => JSON.stringify({ type: 'assistant', message: { model: m, content: [] } }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}
const ON_FABLE = transcript('fable.jsonl', ['claude-opus-5-5', 'claude-fable-5-2']);
const ON_OPUS = transcript('opus.jsonl', ['claude-fable-5-2', 'claude-opus-5-5']);
const ENV = { CLAUDE_PROJECT_DIR: FIX };

function agent(input, transcriptPath, tool = 'Agent') {
  return { tool_name: tool, tool_input: input, transcript_path: transcriptPath, cwd: FIX };
}

test('sessionModel reads the most recent model and survives a missing file', () => {
  assert.strictEqual(sessionModel(ON_FABLE), 'claude-fable-5-2');
  assert.strictEqual(sessionModel(ON_OPUS), 'claude-opus-5-5');
  assert.strictEqual(sessionModel(path.join(FIX, 'none.jsonl')), '');
  assert.strictEqual(sessionModel(undefined), '');
});

test('an explicit Fable model asks, whatever the session runs on', () => {
  for (const model of ['fable', 'Fable', 'claude-fable-5-2']) {
    for (const tool of ['Agent', 'Task']) {
      assert.match(judge(agent({ prompt: 'x', model }, ON_OPUS, tool), ENV) || '', /Fable を指定/, model);
    }
  }
});

test('other models and no model stay silent, even on a Fable session', () => {
  for (const model of ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', undefined]) {
    assert.strictEqual(judge(agent({ prompt: 'x', model }, ON_FABLE), ENV), null, String(model));
  }
  assert.strictEqual(judge(agent({ prompt: 'x', subagent_type: 'general-purpose' }, ON_FABLE), ENV), null);
});

test('a fork asks only while the session runs on Fable', () => {
  assert.match(judge(agent({ prompt: 'x', subagent_type: 'fork' }, ON_FABLE), ENV), /fork/);
  assert.strictEqual(judge(agent({ prompt: 'x', subagent_type: 'fork' }, ON_OPUS), ENV), null);
  assert.strictEqual(judge(agent({ prompt: 'x', subagent_type: 'fork' }, undefined), ENV), null);
});

test('a workflow asks when its script names Fable for a stage', () => {
  const wf = (input) => ({ tool_name: 'Workflow', tool_input: input, cwd: FIX });
  const withFable = "export const meta = {name: 'a', description: 'b'}\nawait agent('x', {model: 'fable'})\n";
  const without = "export const meta = {name: 'a', description: 'fable tales'}\nawait agent('x', {model: 'opus'})\n";
  assert.match(judge(wf({ script: withFable }), ENV), /ワークフロー/);
  assert.match(judge(wf({ script: 'agent("x", {"model": "claude-fable-5-2"})' }), ENV), /ワークフロー/);
  assert.strictEqual(judge(wf({ script: without }), ENV), null);
  assert.strictEqual(judge(wf({ script: "agent('review the fable chapter')" }), ENV), null);

  const file = path.join(FIX, 'saved.js');
  fs.writeFileSync(file, withFable);
  assert.match(judge(wf({ scriptPath: file }), ENV), /ワークフロー/);
  assert.strictEqual(judge(wf({ scriptPath: path.join(FIX, 'missing.js') }), ENV), null);

  fs.writeFileSync(path.join(FIX, '.claude', 'workflows', 'nightly.js'), withFable);
  assert.match(judge(wf({ name: 'nightly' }), ENV), /ワークフロー/);
  assert.strictEqual(judge(wf({ name: 'unknown' }), ENV), null);
  assert.strictEqual(judge(wf({ name: '../../etc' }), ENV), null);
});

test('other tools are ignored', () => {
  assert.strictEqual(judge({ tool_name: 'Bash', tool_input: { command: 'echo fable', model: 'fable' } }, ENV), null);
});

test('CLI: prints an ask decision for Fable, nothing otherwise, and always exits 0', () => {
  const run = (input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, ...ENV } });
  const asked = run(JSON.stringify(agent({ prompt: 'x', model: 'fable' }, ON_OPUS)));
  assert.strictEqual(asked.status, 0);
  const out = JSON.parse(asked.stdout);
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Fable を使ってよい場合だけ許可/);
  const quiet = run(JSON.stringify(agent({ prompt: 'x', model: 'opus' }, ON_FABLE)));
  assert.strictEqual(quiet.status, 0);
  assert.strictEqual(quiet.stdout, '');
  const bad = run('not json');
  assert.strictEqual(bad.status, 0);
  assert.strictEqual(bad.stdout, '');
});
