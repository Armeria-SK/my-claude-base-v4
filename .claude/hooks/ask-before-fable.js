#!/usr/bin/env node
// PreToolUse hook: Fable for a helper agent needs the owner's yes.
// Input: Claude Code hook event JSON on stdin
// Output: when a call would start an agent on Fable, a JSON "ask" decision on stdout (the owner
//         sees a permission prompt with the reason); otherwise nothing. Always exit 0.
//
// Fable is the most expensive model, and helper agents multiply its cost: several run at once and
// each reads the files again. The owner picks the model of the session itself; this hook covers
// the three ways a helper agent can end up on Fable:
//   - Agent / Task with an explicit Fable `model`
//   - Agent / Task with subagent_type "fork" while the session runs on Fable (a fork always
//     uses the session's model)
//   - Workflow whose script names Fable for a stage
// A helper agent with no model does not inherit the session's model here: settings.json sets
// CLAUDE_CODE_SUBAGENT_MODEL, which makes Opus the default for subagents and workflow agents.

const fs = require('fs');
const path = require('path');

const FABLE = /fable/i;
const TAIL_BYTES = 256 * 1024;
const SCRIPT_MAX_BYTES = 512 * 1024;
// model: 'fable' / "model": "claude-fable-5-2" / model: `fable`
const SCRIPT_NAMES_FABLE = /["']?model["']?\s*:\s*["'`][^"'`\n]*fable/i;

function readTail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// The model of the most recent assistant message in the session transcript, or ''.
function sessionModel(transcriptPath) {
  if (!transcriptPath) return '';
  const tail = readTail(transcriptPath, TAIL_BYTES);
  let last = '';
  const re = /"model"\s*:\s*"(claude-[^"]+)"/g;
  let m;
  while ((m = re.exec(tail))) last = m[1];
  return last;
}

function workflowScript(input, root) {
  if (typeof input.script === 'string' && input.script) return input.script;
  const candidates = [];
  if (typeof input.scriptPath === 'string' && input.scriptPath) candidates.push(input.scriptPath);
  if (typeof input.name === 'string' && /^[\w.-]+$/.test(input.name) && root) {
    for (const ext of ['.js', '.mjs']) candidates.push(path.join(root, '.claude', 'workflows', input.name + ext));
  }
  for (const file of candidates) {
    try {
      if (fs.statSync(file).size <= SCRIPT_MAX_BYTES) return fs.readFileSync(file, 'utf8');
    } catch {}
  }
  return '';
}

// Returns null to stay silent, or the reason shown to the owner in the permission prompt.
function judge(payload, env = process.env) {
  const tool = payload.tool_name || '';
  const input = payload.tool_input || {};
  if (tool === 'Agent' || tool === 'Task') {
    if (typeof input.model === 'string' && FABLE.test(input.model)) {
      return reason('この補助エージェントは Fable を指定しています');
    }
    if (input.subagent_type === 'fork' && FABLE.test(sessionModel(payload.transcript_path))) {
      return reason('この会話は Fable で動いており、分身（fork）も Fable で動きます');
    }
    return null;
  }
  if (tool === 'Workflow') {
    const root = env.CLAUDE_PROJECT_DIR || payload.cwd || '';
    if (SCRIPT_NAMES_FABLE.test(workflowScript(input, root))) {
      return reason('このワークフローは Fable で動くエージェントを含みます');
    }
    return null;
  }
  return null;
}

function reason(what) {
  return (
    what + '（使用量が大きくなります）。Fable を使ってよい場合だけ許可してください。 ' +
    '[Fable for a helper agent needs the owner\'s explicit yes. If this is declined, use opus, sonnet or haiku instead; do not retry with Fable.]'
  );
}

module.exports = { judge, sessionModel };

if (require.main === module) {
  let data = '';
  process.stdin.on('data', (c) => (data += c));
  process.stdin.on('end', () => {
    let why = null;
    try {
      why = judge(JSON.parse(data));
    } catch {
      process.exit(0);
    }
    if (why) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: why,
          },
        })
      );
    }
    process.exit(0);
  });
}
