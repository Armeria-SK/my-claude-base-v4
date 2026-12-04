#!/usr/bin/env node
// Stop + PreToolUse hook (both wired as "enforce"): notice Claude writing to the owner in a language
// other than the owner's. Mode = first argument: observe (log only) | enforce (log + block/deny) | else nothing.
// Always exit 0; stdout carries only the enforce decision, written in the owner's language. Fail-open.
//
// Owner language: Japanese unless an owner message in the transcript is clearly English (at least
// MIN_LETTERS letters, Japanese share under OWNER_ENGLISH_SHARE); a message with Japanese in it means
// Japanese; short or letterless messages ("ok", "LGTM") are ignored and earlier ones decide. Tagged
// blocks (pastes, notices) are stripped first. Skipped: sidechain, isMeta, compaction summaries
// (isCompactSummary, isVisibleInTranscriptOnly), tool results, synthetic assistant messages.
//
// Stop: judges each assistant text block written since the owner's latest non-tool-result entry
//   (a task-notification turn starts fresh too; falls back to last_assistant_message); wrong-language
//   letters are added up and, at MIN_LETTERS or more, {"decision":"block"} is returned once per chain
//   (never when stop_hook_active).
// PreToolUse (mcp__ccd_turn__wrap_up, AskUserQuestion): the owner-facing prose in tool_input, at
//   MIN_TOOL_LETTERS or more in the wrong language, is denied (permissionDecision "deny").
//
// Judgment: fenced/inline code, URLs, file paths, file-name-like and ALL-CAPS tokens are removed,
// then letters are counted. Wrong = Japanese expected and under MIN_JAPANESE_SHARE Japanese, or not
// expected and over MAX_JAPANESE_SHARE. Only the first JUDGE_MAX_CHARS characters are judged.
//
// Log: <CLAUDE_PROJECT_DIR>/.claude/logs/reply-language.jsonl, flagged texts only, at most
// LOG_MAX_LINES lines; no CLAUDE_PROJECT_DIR (never the payload cwd) -> no log.
//
// Known limits: a few drifted words under the letter minimum are never flagged; an English reply the
// owner asked for is flagged (the reason tells Claude to re-send as is); Chinese counts as Japanese.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MIN_LETTERS = 20;
const MIN_TOOL_LETTERS = 15;
const MIN_JAPANESE_SHARE = 0.2;
const MAX_JAPANESE_SHARE = 0.5;
const OWNER_ENGLISH_SHARE = 0.05;
const JUDGE_MAX_CHARS = 20000;
const LOG_MAX_LINES = 500;
const LOG_HEAD_CHARS = 80;
const LOG_REL = path.join('.claude', 'logs', 'reply-language.jsonl');
const TOOL_PROSE_KEYS = new Set(['recap', 'ask', 'label', 'question', 'header', 'description']);
const TOOLS = new Set(['mcp__ccd_turn__wrap_up', 'AskUserQuestion']);
const TAGGED = /<([\w-]+)(?:\s[^>]*)?>[\s\S]*?<\/\1(?:\s[^>]*)?>/g;

const BLOCK_REASON =
  '今回のターンの返事が持ち主の言語（日本語）になっていません。同じ内容を日本語で出し直し、以降も日本語で書いてください（コード・識別子は英語のまま）。' +
  '持ち主が英語で頼んだ返事なら、そのまま出し直してください';
const BLOCK_REASON_EN =
  "Your messages this turn were not in the owner's language (English). Say it again in English and continue in English (code and identifiers stay as they are). If the owner asked for Japanese, re-send as is.";
const DENY_REASON = '持ち主に見せる文章が日本語になっていません。日本語に書き直して、もう一度呼び出してください（コード・識別子は英語のまま）。';
const DENY_REASON_EN = "The text shown to the owner is not in the owner's language (English). Rewrite it in English and call again. If the owner asked for Japanese, call again as is.";

// The owner's latest real message decides the expected language; replies = assistant text after it.
function readTranscript(file) {
  let ja = true;
  let replies = [];
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      const c = e && e.message && e.message.content;
      if (!e || e.isSidechain) continue;
      // Any non-tool_result user entry starts a new turn (agent reports and hook feedback are isMeta).
      if (e.type === 'user' && !(Array.isArray(c) && c.some((b) => b && b.type === 'tool_result'))) replies = [];
      if (e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly || (!Array.isArray(c) && typeof c !== 'string')) continue;
      const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : c;
      const text = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
      if (e.type === 'assistant') {
        if (e.message.model !== '<synthetic>') replies.push(text);
      } else if (e.type === 'user' && !blocks.some((b) => b && b.type === 'tool_result')) {
        const v = judge(text.replace(TAGGED, ' '));
        if (v.letters >= MIN_LETTERS && v.share < OWNER_ENGLISH_SHARE) ja = false;
        else if (v.letters && v.share >= OWNER_ENGLISH_SHARE) ja = true;
      }
    }
  } catch {
    /* unreadable: Japanese expected, no replies */
  }
  return { ja, replies: replies.filter(Boolean) };
}

function collectProse(v, out) {
  if (Array.isArray(v)) v.forEach((x) => collectProse(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'string' && TOOL_PROSE_KEYS.has(k)) out.push(x);
      else collectProse(x, out);
    }
  }
  return out;
}

// expectJa: Japanese is expected. Wrong language over `min` letters = drift.
function judge(text, expectJa = true, min = MIN_LETTERS) {
  const prose = String(text)
    .slice(0, JUDGE_MAX_CHARS)
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:[A-Za-z]:)?[\w.~-]*[\\/][\w.~\\/-]*/g, ' ')
    .replace(/\w+(?:[-_.]\w+)+|\b[A-Z][A-Z0-9]+\b/g, ' ');
  const letters = (prose.match(/\p{L}/gu) || []).length;
  const japanese = (prose.match(/[\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Han}]/gu) || []).filter((c) => /\p{L}/u.test(c)).length;
  const share = letters === 0 ? 1 : japanese / letters;
  const wrong = expectJa ? share < MIN_JAPANESE_SHARE : share > MAX_JAPANESE_SHARE;
  return { letters, share, drift: letters >= min && wrong };
}

function appendLog(entry) {
  const root = process.env.CLAUDE_PROJECT_DIR;
  if (!root) return;
  const file = path.join(root, LOG_REL);
  let lines = 0;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').length - 1;
  } catch {
    lines = 0;
  }
  if (lines >= LOG_MAX_LINES) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

function main() {
  const mode = process.argv[2];
  if (mode !== 'observe' && mode !== 'enforce') return;
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const pre = payload.hook_event_name === 'PreToolUse';
  if (pre && !TOOLS.has(payload.tool_name)) return;
  const { ja, replies } = readTranscript(payload.transcript_path);
  const last = payload.last_assistant_message;
  if (!pre && typeof last === 'string' && !replies.join('\n').includes(last)) replies.push(last);
  // Replies are judged one by one (a short English line must not be diluted by a Japanese one);
  // the owner-facing tool prose is judged as one text.
  const prose = pre ? [collectProse(payload.tool_input, []).join('\n')] : replies;
  const bad = prose.map((t) => ({ t, v: judge(t, ja, 1) })).filter((x) => x.v.drift);
  const letters = bad.reduce((n, x) => n + x.v.letters, 0);
  if (letters < (pre ? MIN_TOOL_LETTERS : MIN_LETTERS)) return;
  try {
    appendLog({
      time: new Date().toISOString(),
      session: typeof payload.session_id === 'string' ? payload.session_id : null,
      letters,
      japaneseShare: Math.round((bad.reduce((n, x) => n + x.v.share * x.v.letters, 0) / letters) * 1000) / 1000,
      mode,
      head: Array.from(bad[0].t).slice(0, LOG_HEAD_CHARS).join(''),
    });
  } catch {
    /* the log is best-effort */
  }
  if (mode !== 'enforce') return;
  if (pre) {
    const permissionDecisionReason = ja ? DENY_REASON : DENY_REASON_EN;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }));
  } else if (payload.stop_hook_active !== true) {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: ja ? BLOCK_REASON : BLOCK_REASON_EN }));
  }
}

if (require.main === module) {
  try {
    main();
  } catch {
    /* fail-open */
  }
  process.exitCode = 0;
}

module.exports = { judge, BLOCK_REASON, BLOCK_REASON_EN, DENY_REASON, DENY_REASON_EN, MIN_TOOL_LETTERS, MIN_LETTERS, MIN_JAPANESE_SHARE, LOG_MAX_LINES, JUDGE_MAX_CHARS };
