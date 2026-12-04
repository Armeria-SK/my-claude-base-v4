// node --test .claude/hooks/lib/check-reply-language.test.js
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'check-reply-language.js');
const { judge, BLOCK_REASON, BLOCK_REASON_EN, DENY_REASON, DENY_REASON_EN, MIN_LETTERS, MIN_JAPANESE_SHARE, LOG_MAX_LINES, JUDGE_MAX_CHARS } = require(HOOK);

const LOG_REL = path.join('.claude', 'logs', 'reply-language.jsonl');

const ENGLISH =
  'The change is complete and every test passes. I rewrote the parser so that quoted values are ' +
  'no longer mistaken for flags, added probe rows for each accepted spelling, and confirmed the ' +
  'result by running the hook by hand. Nothing has been pushed yet, so the next step is yours.';
const JAPANESE = (
  '変更は終わり、テストはすべて通りました。引用符の中の文字を旗と見間違えないように読み取り部分を書き直し、' +
  '受け付ける書き方ごとに確認用の行を足し、手で hook を動かして結果を確かめました。' +
  'まだどこにも送っていないので、次の一手はお任せします。'
).repeat(3);
const CODE_BLOCK =
  '```js\n' + 'function example(input) { return input.map((value) => value.trim()).filter(Boolean); }\n'.repeat(60) + '```';

const roots = [];
after(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crl-'));
  roots.push(root);
  return root;
}

// root === null -> run without CLAUDE_PROJECT_DIR.
function run(mode, payload, root, opts = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  if (root) env.CLAUDE_PROJECT_DIR = root;
  const r = spawnSync(process.execPath, mode === undefined ? [HOOK] : [HOOK, mode], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env,
    cwd: opts.cwd || root || os.tmpdir(),
    encoding: 'utf8',
  });
  return r;
}

const logLines = (root) => {
  const file = path.join(root, LOG_REL);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};

const stop = (text, extra = {}) => ({
  session_id: 'sess-1', hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: text, ...extra,
});

test('judge: long Japanese is not drift', () => {
  const v = judge(JAPANESE);
  assert.ok(v.letters >= MIN_LETTERS);
  assert.strictEqual(v.drift, false);
});

test('judge: long English is drift', () => {
  const v = judge(ENGLISH);
  assert.ok(v.letters >= MIN_LETTERS);
  assert.ok(v.share < MIN_JAPANESE_SHARE);
  assert.strictEqual(v.drift, true);
});

test('judge: short English (under the letter minimum) is not drift', () => {
  const v = judge('Done. All good.');
  assert.ok(v.letters < MIN_LETTERS);
  assert.strictEqual(v.drift, false);
});

test('judge: Japanese prose around a large code block is not drift', () => {
  const text = `${JAPANESE}\n\n${CODE_BLOCK}\n\n以上です。`;
  assert.strictEqual(judge(text).drift, false);
  assert.strictEqual(judge(`${JAPANESE}\n\n${CODE_BLOCK.replace(/```/g, '')}`).drift, true, 'the same code unfenced would count');
});

test('judge: inline code, URLs and file paths are not counted', () => {
  const noise =
    ' `someIdentifierWithAVeryLongEnglishName` https://example.com/a/long/english/path/to/some/page ' +
    'D:/work/project/src/components/widgets/button.js .claude/hooks/lib/parser.js';
  const short = '確認しました。問題ありません。';
  assert.strictEqual(judge(short + noise.repeat(8)).letters, judge(short).letters);
});

test('judge: Japanese punctuation is not counted as a Japanese letter', () => {
  const v = judge('、。「」・'.repeat(50) + 'かな漢字カナ');
  assert.strictEqual(v.letters, 6);
  assert.strictEqual(v.share, 1);
});

test('judge: only the first JUDGE_MAX_CHARS characters are judged', () => {
  const head = 'あ'.repeat(JUDGE_MAX_CHARS);
  const tail = ' english words after the judged part'.repeat(5000);
  const v = judge(head + tail);
  assert.strictEqual(v.letters, JUDGE_MAX_CHARS);
  assert.strictEqual(v.drift, false);
  assert.strictEqual(judge('あ'.repeat(100) + tail).drift, true, 'the same tail inside the judged part counts');
});

test('judge: English prose with a few Japanese words is drift', () => {
  const v = judge(`${ENGLISH} 以上です。ありがとう。`);
  assert.ok(v.share > 0 && v.share < MIN_JAPANESE_SHARE);
  assert.strictEqual(v.drift, true);
});

test('observe: long English is allowed and writes exactly one log line', () => {
  const root = tempRoot();
  const r = run('observe', stop(ENGLISH), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  const lines = logLines(root);
  assert.strictEqual(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.strictEqual(entry.session, 'sess-1');
  assert.strictEqual(entry.mode, 'observe');
  assert.strictEqual(entry.letters, judge(ENGLISH).letters);
  assert.strictEqual(entry.japaneseShare, 0);
  assert.strictEqual(entry.head, ENGLISH.slice(0, 80));
  assert.ok(!Number.isNaN(Date.parse(entry.time)));
});

test('observe: long Japanese is allowed and writes nothing', () => {
  const root = tempRoot();
  const r = run('observe', stop(JAPANESE), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(fs.existsSync(path.join(root, '.claude')), false);
});

test('enforce: long English is blocked with the reason, and logged', () => {
  const root = tempRoot();
  const r = run('enforce', stop(ENGLISH), root);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.decision, 'block');
  assert.strictEqual(out.reason, BLOCK_REASON);
  assert.strictEqual(logLines(root).length, 1);
  assert.strictEqual(JSON.parse(logLines(root)[0]).mode, 'enforce');
});

test('enforce: long Japanese is allowed', () => {
  const root = tempRoot();
  const r = run('enforce', stop(JAPANESE), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('enforce: stop_hook_active true is never blocked (no second block in one chain)', () => {
  const root = tempRoot();
  const r = run('enforce', stop(ENGLISH, { stop_hook_active: true }), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('enforce: short English is allowed', () => {
  const root = tempRoot();
  const r = run('enforce', stop('Done. All tests pass.'), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('the block reason carries the English-on-request exception', () => {
  assert.match(BLOCK_REASON, /持ち主が英語で頼んだ返事なら、そのまま出し直してください/);
  assert.match(BLOCK_REASON, /日本語で出し直し/);
});

for (const mode of ['off', undefined, 'bogus']) {
  test(`mode ${mode === undefined ? '(no argument)' : mode}: no output, no log`, () => {
    const root = tempRoot();
    const r = run(mode, stop(ENGLISH), root);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
    assert.strictEqual(fs.existsSync(path.join(root, '.claude')), false);
  });
}

for (const mode of ['observe', 'enforce']) {
  test(`${mode}: malformed stdin, a missing field and a non-string field exit 0 silently`, () => {
    const root = tempRoot();
    for (const input of ['not json', '', '{}', JSON.stringify({ last_assistant_message: [ENGLISH] }), 'null']) {
      const r = run(mode, input, root);
      assert.strictEqual(r.status, 0, `${JSON.stringify(input)}: ${r.stderr}`);
      assert.strictEqual(r.stdout, '');
    }
    assert.strictEqual(fs.existsSync(path.join(root, '.claude')), false);
  });
}

test('no CLAUDE_PROJECT_DIR: nothing is written anywhere, even with a cwd in the payload', () => {
  const payloadCwd = tempRoot();
  const processCwd = tempRoot();
  const r = run('observe', stop(ENGLISH, { cwd: payloadCwd }), null, { cwd: processCwd });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.deepStrictEqual(fs.readdirSync(payloadCwd), []);
  assert.deepStrictEqual(fs.readdirSync(processCwd), []);
});

test('the log goes under CLAUDE_PROJECT_DIR, not the cwd in the payload', () => {
  const root = tempRoot();
  const payloadCwd = tempRoot();
  run('observe', stop(ENGLISH, { cwd: payloadCwd }), root, { cwd: payloadCwd });
  assert.strictEqual(logLines(root).length, 1);
  assert.deepStrictEqual(fs.readdirSync(payloadCwd), []);
});

test('a log already at the cap is not appended to; one line under the cap still is', () => {
  const root = tempRoot();
  const file = path.join(root, LOG_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n'.repeat(LOG_MAX_LINES - 1));
  run('observe', stop(ENGLISH), root);
  assert.strictEqual(logLines(root).length, LOG_MAX_LINES);
  const r = run('observe', stop(ENGLISH), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(logLines(root).length, LOG_MAX_LINES);
});

test('enforce still blocks when the log cannot be written (the logs path is a file)', () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'logs'), 'not a directory');
  const r = run('enforce', stop(ENGLISH), root);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).decision, 'block');
  const o = run('observe', stop(ENGLISH), root);
  assert.strictEqual(o.status, 0, o.stderr);
  assert.strictEqual(o.stdout, '');
});

// --- speaker-aware behaviour: transcript and PreToolUse ---

const FIX = path.resolve(__dirname, '..', '..', '..', 'tmp', 'reply-language');
fs.mkdirSync(FIX, { recursive: true });
after(() => fs.rmSync(FIX, { recursive: true, force: true }));

const userMsg = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const asst = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
let fixtureCount = 0;
function transcript(entries) {
  const file = path.join(FIX, `t${fixtureCount++}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}
const OWNER_JA = userMsg('ハーネスの修正をお願いします');
const OWNER_EN = userMsg('Please fix the harness settings for me');
const NOISE = [
  { type: 'user', isMeta: true, message: { role: 'user', content: 'Another Claude session sent a message: plain English notice here' } },
  userMsg('<system-reminder>Codebase instructions in English, quite long indeed.</system-reminder>'),
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'English tool output goes here.' }] } },
];
const stopWith = (file, last, extra = {}) => stop(last, { transcript_path: file, ...extra });
const pre = (tool, input, file) => ({
  session_id: 'sess-1', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, transcript_path: file,
});

test('stop: a turn started by an agent report (isMeta) does not re-judge the earlier turn', () => {
  const file = transcript([OWNER_JA, asst('Committing and opening the PR.'), NOISE[0], asst('補助の報告を確認しました。')]);
  const r = run('enforce', stopWith(file, '補助の報告を確認しました。'), tempRoot());
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('stop: Japanese speaker, short English mid-turn line then Japanese final -> blocked', () => {
  const file = transcript([OWNER_JA, asst('Committing and opening the PR.'), asst('完了しました。確認をお願いします。')]);
  const r = run('enforce', stopWith(file, '完了しました。確認をお願いします。'), tempRoot());
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.decision, 'block');
  assert.strictEqual(out.reason, BLOCK_REASON);
});

test('stop: Japanese speaker, Japanese replies with code and paths -> allowed; injected notices do not set the language', () => {
  const file = transcript([
    OWNER_JA, ...NOISE,
    asst('修正しました。`check-reply-language.js` と D:/my-claude-base-v4/.claude/hooks/lib/check-reply-language.test.js を直しました。'),
  ]);
  const r = run('enforce', stopWith(file, '以上です'), tempRoot());
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('stop: replies before the owner latest message are not judged', () => {
  const file = transcript([OWNER_EN, asst('Everything is finished and pushed to the branch.'), OWNER_JA, asst('はい、続けます。')]);
  const r = run('enforce', stopWith(file, 'はい、続けます。'), tempRoot());
  assert.strictEqual(r.stdout, '');
});

test('stop: English speaker + English reply -> allowed', () => {
  const file = transcript([OWNER_EN, asst('Everything is finished and pushed to the branch.')]);
  const r = run('enforce', stopWith(file, 'Everything is finished and pushed to the branch.'), tempRoot());
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '');
});

test('stop: English speaker + Japanese reply -> blocked, reason in English', () => {
  const file = transcript([OWNER_EN, asst(JAPANESE)]);
  const r = run('enforce', stopWith(file, JAPANESE), tempRoot());
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.decision, 'block');
  assert.strictEqual(out.reason, BLOCK_REASON_EN);
});

test('stop: stop_hook_active -> no second block even in the wrong language', () => {
  const file = transcript([OWNER_JA, asst('Committing and opening the PR.')]);
  const r = run('enforce', stopWith(file, 'Committing and opening the PR.', { stop_hook_active: true }), tempRoot());
  assert.strictEqual(r.stdout, '');
});

test('stop: unreadable transcript falls back to last_assistant_message, Japanese expected', () => {
  const missing = path.join(FIX, 'does-not-exist.jsonl');
  assert.strictEqual(JSON.parse(run('enforce', stopWith(missing, ENGLISH), tempRoot()).stdout).decision, 'block');
  assert.strictEqual(run('enforce', stopWith(missing, JAPANESE), tempRoot()).stdout, '');
  const garbage = path.join(FIX, 'garbage.jsonl');
  fs.writeFileSync(garbage, 'not json\n{{{\n');
  assert.strictEqual(JSON.parse(run('enforce', stopWith(garbage, ENGLISH), tempRoot()).stdout).decision, 'block');
});

test('stop: observe logs the combined drift but does not block', () => {
  const root = tempRoot();
  const file = transcript([OWNER_JA, asst('Committing and opening the PR now.')]);
  const r = run('observe', stopWith(file, '完了'), root);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(logLines(root).length, 1);
});

test('wrap_up: English recap for a Japanese speaker -> deny in Japanese', () => {
  const file = transcript([OWNER_JA]);
  const r = run('enforce', pre('mcp__ccd_turn__wrap_up', { recap: 'Opened the pull request and all tests pass.', actions: [{ label: 'はい' }] }, file), tempRoot());
  assert.strictEqual(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.strictEqual(out.hookEventName, 'PreToolUse');
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY_REASON);
});

test('wrap_up: Japanese recap -> allowed; English action label alone is denied', () => {
  const file = transcript([OWNER_JA]);
  const ok = run('enforce', pre('mcp__ccd_turn__wrap_up', { recap: 'PR を出しました。テストは全部通っています。', ask: '直しますか？', actions: [{ label: 'はい' }] }, file), tempRoot());
  assert.strictEqual(ok.stdout, '');
  const bad = run('enforce', pre('mcp__ccd_turn__wrap_up', { recap: '完了', actions: [{ label: 'Yes, go ahead and fix it' }] }, file), tempRoot());
  assert.strictEqual(JSON.parse(bad.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('AskUserQuestion: English options for a Japanese speaker -> deny; English speaker -> allowed', () => {
  const input = { questions: [{ question: 'Which branch should I use?', header: 'Branch', options: [{ label: 'main branch', description: 'Use the main branch' }] }] };
  const deny = run('enforce', pre('AskUserQuestion', input, transcript([OWNER_JA])), tempRoot());
  assert.strictEqual(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const allow = run('enforce', pre('AskUserQuestion', input, transcript([OWNER_EN])), tempRoot());
  assert.strictEqual(allow.stdout, '');
});

test('PreToolUse: other tools and fields are ignored; short prose is under the minimum', () => {
  const file = transcript([OWNER_JA]);
  assert.strictEqual(run('enforce', pre('Bash', { command: 'echo hello there my friend, how are you' }, file), tempRoot()).stdout, '');
  assert.strictEqual(run('enforce', pre('mcp__ccd_turn__wrap_up', { recap: 'Done.' }, file), tempRoot()).stdout, '');
  assert.strictEqual(run('observe', pre('mcp__ccd_turn__wrap_up', { recap: 'Opened the pull request and all tests pass.' }, file), tempRoot()).stdout, '');
});

// --- owner-language and reply-collection edge cases ---

const verdict = (entries, last) => run('enforce', stopWith(transcript(entries), last), tempRoot()).stdout;
const BLOCKED = (out) => JSON.parse(out).decision === 'block';
const EN_REPLY = 'Everything is finished and pushed to the branch.';

test('owner: compaction summaries and transcript-only entries do not set the language', () => {
  const summary = { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } };
  const visible = { ...summary, isCompactSummary: undefined, isVisibleInTranscriptOnly: true };
  for (const s of [summary, visible]) assert.strictEqual(verdict([OWNER_JA, s, asst('はい、続けます。')], 'はい、続けます。'), '');
  assert.ok(BLOCKED(verdict([OWNER_JA, summary, asst(EN_REPLY)], EN_REPLY)));
});

test('owner: short or mixed messages keep the earlier language; clearly English switches', () => {
  for (const m of ['ok', 'LGTM', 'A', 'ん？aws？', 'questions.mdの質問ここでください']) {
    assert.ok(BLOCKED(verdict([OWNER_JA, userMsg(m), asst(EN_REPLY)], EN_REPLY)), m);
    if (!/[ぁ-ん]/.test(m)) assert.strictEqual(verdict([OWNER_EN, userMsg(m), asst(EN_REPLY)], EN_REPLY), '', m);
  }
  const trace = '直してください\n' + 'at Object.<anonymous> (/x/y.js:1:1) Error: something failed badly in module loader\n'.repeat(1);
  assert.ok(BLOCKED(verdict([OWNER_JA, userMsg(trace), asst(EN_REPLY)], EN_REPLY)));
  assert.strictEqual(verdict([OWNER_JA, OWNER_EN, asst(EN_REPLY)], EN_REPLY), '');
});

test('owner: pasted blocks with an id on the closing tag are stripped', () => {
  const paste = '直してください<pasted_content id="a1">Error: something failed badly in the module loader of the build tool, again and again</pasted_content id="a1">';
  assert.ok(BLOCKED(verdict([OWNER_EN, userMsg(paste), asst(EN_REPLY)], EN_REPLY)));
});

test('stop: a task-notification turn does not re-judge earlier replies and does not set the language', () => {
  const note = userMsg('<task-notification>English agent finished with all of its work</task-notification>');
  assert.strictEqual(verdict([OWNER_JA, asst('Committing and opening the PR now.'), note, asst('完了しました。')], '完了しました。'), '');
});

test('stop: synthetic assistant messages are skipped', () => {
  const syn = { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested by the system.' }] } };
  assert.strictEqual(verdict([OWNER_JA, syn, asst('完了しました。')], '完了しました。'), '');
});

test('judge: bare file names, ALL-CAPS tokens and hyphenated identifiers are not counted', () => {
  assert.ok(judge('validate.mjs: PASS settings, PASS rules-budget').letters < MIN_LETTERS);
  assert.ok(judge('- session-start.js\n- docs-repo.mjs\n- check_reply.test.js').letters === 0);
});

test('the English reasons carry the Japanese-on-request exception', () => {
  assert.match(BLOCK_REASON_EN, /If the owner asked for Japanese, re-send as is/);
  assert.match(DENY_REASON_EN, /If the owner asked for Japanese/);
});
