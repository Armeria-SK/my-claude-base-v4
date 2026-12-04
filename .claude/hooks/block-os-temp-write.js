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
const { segments, stripHeredocs, stripQuotedContent } = require('./lib/parse-cmd');
const { findSubcmdIndex } = require('./lib/git-parse');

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
// token, so a workspace path such as D:/work/tmp/x or ./tmp/x never matches. Backslashes are
// turned into slashes before matching.
const TOKEN_START = '(?:^|[\\s"\'=>(|;&`])';
const PATH_PATTERNS = [
  new RegExp(TOKEN_START + '/(?:var/)?tmp(?:[/\\s"\');|&]|$)'),
  /\$\{?(?:TMPDIR|TEMP|TMP)\b/,
  /\$env:(?:TEMP|TMP)\b/i,
  /%(?:TEMP|TMP)%/i,
  /\/AppData\/Local\/Temp(?:[/\s"';|&)]|$)/i,
  /\$\{?env:LOCALAPPDATA\}?\/+Temp\b/i,
];
// Calls that create or locate a temp file from code.
const CODE_PATTERNS = [
  /\bmktemp\b/,
  /\bNew-TemporaryFile\b/i,
  /\bGetTemp(?:Path|FileName)\b/i,
  /\btmpdir\s*\(/,
  /\btempfile\.(?:mkdtemp|mkstemp|gettempdir|NamedTemporaryFile|TemporaryDirectory)\b/,
];
const ALL_PATTERNS = [...PATH_PATTERNS, ...CODE_PATTERNS];

// Commands that only read. Naming a temp location in one of these is harmless (searching the code
// for "mktemp", reading a log a tool left there); only where their output is redirected matters.
const READ_ONLY = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'cat', 'head', 'tail', 'less', 'more', 'ls', 'dir',
  'type', 'wc', 'stat', 'file', 'test', 'sort', 'uniq',
  'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'get-item', 'test-path',
]);
const READ_ONLY_GIT = new Set(['grep', 'log', 'show', 'diff', 'status', 'blame', 'ls-files', 'rev-parse']);
const MESSAGE_GIT = new Set(['commit', 'tag', 'merge']);
// Commands whose quoted arguments are prose (titles, bodies, comments), not paths or code.
const PROSE_ARGS = new Set(['gh']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'py', 'bash', 'sh', 'pwsh', 'powershell', 'deno', 'bun', 'ruby', 'perl']);
const HARMLESS_SINK = /^(?:\/dev\/null|nul|\$null|&\d)$/i;

// Where a segment's output is redirected to (targets other than /dev/null and friends).
function redirectTargets(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^\d*>{1,2}(.*)$/.exec(args[i]);
    if (!m) continue;
    const target = m[1] || args[i + 1] || '';
    if (target && !HARMLESS_SINK.test(target)) out.push(target);
  }
  return out;
}

// The part of one command segment that can send a write to a temp location.
function writeRelevantText(seg) {
  const args = seg.args || [];
  if (READ_ONLY.has(seg.cmd)) return { text: redirectTargets(args).join(' '), patterns: PATH_PATTERNS };
  if (seg.cmd === 'git') {
    const sub = args[findSubcmdIndex(args)];
    if (READ_ONLY_GIT.has(sub)) return { text: redirectTargets(args).join(' '), patterns: PATH_PATTERNS };
    // A commit message may talk about temp directories: judge the command without its quoted text.
    if (MESSAGE_GIT.has(sub)) return { text: stripQuotedContent(seg.raw || ''), patterns: ALL_PATTERNS };
  }
  // A pull request body may talk about temp directories: judge the command without its quoted text.
  if (PROSE_ARGS.has(seg.cmd)) return { text: stripQuotedContent(seg.raw || ''), patterns: ALL_PATTERNS };
  return { text: seg.raw || seg.cmd + ' ' + args.join(' '), patterns: ALL_PATTERNS };
}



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
    // directory does not trip the patterns.
    const clean = (t) => {
      const s = String(t).replace(/\\/g, '/');
      return root.length > 3 ? s.split(new RegExp(escapeRe(root), 'i')).join('WORKSPACE_ROOT') : s;
    };
    const hit = (t, patterns) => patterns.some((re) => re.test(clean(t)));
    const blocked = 'BLOCKED: this command uses the OS temp directory. ' + advice(root);

    let segs = [];
    try {
      segs = segments(command);
    } catch {}
    // Could not be split into commands: judge the text as a whole.
    if (segs.length === 0) return hit(command, ALL_PATTERNS) ? blocked : null;
    // What the splitter leaves out (a bare assignment such as F=$(mktemp)) is judged too.
    let rest = stripHeredocs(command);
    for (const seg of segs) {
      const { text, patterns } = writeRelevantText(seg);
      if (text && hit(text, patterns)) return blocked;
      if (seg.raw) rest = rest.replace(seg.raw, ' ');
    }
    if (hit(rest, ALL_PATTERNS)) return blocked;
    // Code fed to an interpreter through a heredoc is not in the segments: judge the whole text.
    if (/<</.test(command) && segs.some((s) => INTERPRETERS.has(s.cmd)) && hit(command, ALL_PATTERNS)) return blocked;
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
