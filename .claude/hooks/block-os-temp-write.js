#!/usr/bin/env node
// PreToolUse hook: keeps scratch work inside the workspace.
// Input: Claude Code hook event JSON on stdin
// Output: for a write aimed at the OS temp directory, message on stderr + exit 2 (block); otherwise exit 0
//
// The owner's rule is that temporary work happens in <workspace>/tmp/<topic>/ and is deleted when
// the task is done. Files left in the OS temp directory (or the per-session scratchpad that lives
// under it) are invisible to the owner and are never cleaned up, so this hook turns the rule into
// a mechanical stop:
//   - Write / Edit / MultiEdit / NotebookEdit: the target path may not be under an OS temp directory.
//   - Bash / PowerShell: the command may not name an OS temp location or call a temp-file maker.
// A path inside the workspace is always allowed, even when the workspace itself sits under a temp
// directory (test fixtures, CI runners).

const os = require('os');
const path = require('path');

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

// Lower-case, forward slashes, no trailing slash. Git Bash drive form (/c/Users) becomes c:/users.
function norm(p) {
  let s = String(p || '').trim().replace(/^\\\\\?\\/, '').replace(/\\/g, '/');
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(s);
  if (m && process.platform === 'win32') s = m[1] + ':' + (m[2] || '/');
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && !/^[a-zA-Z]:\/$/.test(s)) s = s.replace(/\/$/, '');
  return s.toLowerCase();
}

function isUnder(p, root) {
  if (!p || !root) return false;
  return p === root || p.startsWith(root.endsWith('/') ? root : root + '/');
}

function tempRoots(env) {
  const roots = [os.tmpdir(), env.TEMP, env.TMP, env.TMPDIR, '/tmp', '/var/tmp', 'C:/Windows/Temp'];
  if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, 'Temp'));
  return [...new Set(roots.filter(Boolean).map(norm))];
}

function workspaceRoot(payload, env) {
  return norm(env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd());
}

function advice(root) {
  return (
    'Temporary files belong in ' + root + '/tmp/<topic>/ (create the folder, and delete it when the task is done). ' +
    'Do not use the OS temp directory or the session scratchpad.'
  );
}

// Shell text that names an OS temp location. Each pattern requires the location to start a path
// token, so a workspace path such as D:/work/tmp/x or ./tmp/x never matches.
const TOKEN_START = '(?:^|[\\s"\'=>(|;&`])';
const SHELL_TEMP_PATTERNS = [
  new RegExp(TOKEN_START + '/(?:var/)?tmp(?:[/\\s"\');|&]|$)'),
  /\$\{?(?:TMPDIR|TEMP|TMP)\b/,
  /\$env:(?:TEMP|TMP)\b/i,
  /%(?:TEMP|TMP)%/i,
  /[\\/]AppData[\\/]Local[\\/]Temp(?:[\\/\s"']|$)/i,
  /\bmktemp\b/,
  /\bNew-TemporaryFile\b/i,
  /\bGetTemp(?:Path|FileName)\b/i,
  /\b(?:os\.tmpdir|tempfile\.(?:mkdtemp|mkstemp|gettempdir|NamedTemporaryFile|TemporaryDirectory))\b/,
];

// Returns null to allow, or the reason string to block.
function judge(payload, env = process.env) {
  const tool = payload.tool_name || '';
  const input = payload.tool_input || {};
  const root = workspaceRoot(payload, env);
  const roots = tempRoots(env);

  if (FILE_TOOLS.has(tool)) {
    const raw = input.file_path || input.notebook_path || '';
    if (!raw) return null;
    const isAbs = path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/');
    const target = norm(isAbs ? raw : path.resolve(payload.cwd || process.cwd(), raw));
    if (isUnder(target, root)) return null;
    if (roots.some((r) => isUnder(target, r))) {
      return 'BLOCKED: ' + tool + ' into the OS temp directory (' + raw + '). ' + advice(root);
    }
    return null;
  }

  if (SHELL_TOOLS.has(tool)) {
    const command = String(input.command || '');
    if (!command) return null;
    // Drop every mention of the workspace itself first, so a workspace that lives under a temp
    // directory does not trip the patterns below.
    let text = command.replace(/\\/g, '/');
    if (root.length > 3) text = text.split(new RegExp(escapeRe(root), 'i')).join('WORKSPACE_ROOT');
    if (SHELL_TEMP_PATTERNS.some((re) => re.test(text))) {
      return 'BLOCKED: this command uses the OS temp directory. ' + advice(root);
    }
    return null;
  }

  return null;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { judge, norm, isUnder, tempRoots };

if (require.main === module) {
  let data = '';
  process.stdin.on('data', (c) => (data += c));
  process.stdin.on('end', () => {
    let reason = null;
    try {
      reason = judge(JSON.parse(data));
    } catch {
      process.exit(0);
    }
    if (reason) {
      console.error(reason);
      process.exit(2);
    }
    process.exit(0);
  });
}
