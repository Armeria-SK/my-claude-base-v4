// Tests for block-os-temp-write.js: scratch work stays inside the workspace.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'block-os-temp-write.js');
const { judge, norm, isUnder } = require('../block-os-temp-write.js');

const ROOT = process.platform === 'win32' ? 'D:/work/base' : '/home/dev/base';
const ENV = { CLAUDE_PROJECT_DIR: ROOT };
const OS_TMP = os.tmpdir();

function file(tool, p, cwd = ROOT) {
  const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  return { tool_name: tool, cwd, tool_input: { [key]: p } };
}
function shell(command, tool = 'Bash') {
  return { tool_name: tool, cwd: ROOT, tool_input: { command } };
}

test('norm: slashes, case, trailing slash, Git Bash drive form', () => {
  assert.strictEqual(norm('D:\\Work\\Base\\'), 'd:/work/base');
  if (process.platform === 'win32') assert.strictEqual(norm('/c/Users/me/x'), 'c:/users/me/x');
  assert.strictEqual(isUnder('d:/work/base/tmp/x', 'd:/work/base'), true);
  assert.strictEqual(isUnder('d:/work/base-other/x', 'd:/work/base'), false);
});

test('file tools: a path under the OS temp directory is blocked', () => {
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    const reason = judge(file(tool, path.join(OS_TMP, 'claude', 's', '123', 'scratchpad', 'note.md')), ENV);
    assert.match(reason, /^BLOCKED: /, tool);
    assert.match(reason, /tmp\/<topic>\//);
  }
});

test('file tools: /tmp and /var/tmp are blocked', () => {
  assert.match(judge(file('Write', '/tmp/out.txt'), ENV), /^BLOCKED: /);
  assert.match(judge(file('Write', '/var/tmp/out.txt'), ENV), /^BLOCKED: /);
});

test('file tools: workspace paths are allowed, including the workspace tmp folder', () => {
  assert.strictEqual(judge(file('Write', ROOT + '/tmp/probe/out.txt'), ENV), null);
  assert.strictEqual(judge(file('Edit', ROOT + '/dev/app/src/a.js'), ENV), null);
  assert.strictEqual(judge(file('Write', 'tmp/probe/out.txt'), ENV), null);
});

test('file tools: other locations outside the workspace are not this hook\'s business', () => {
  const elsewhere = process.platform === 'win32' ? 'E:/notes/a.md' : '/home/dev/notes/a.md';
  assert.strictEqual(judge(file('Write', elsewhere), ENV), null);
});

test('file tools: a workspace that itself lives under the temp directory is allowed', () => {
  const root = path.join(OS_TMP, 'fixture-root');
  const payload = file('Write', path.join(root, 'tmp', 'x.txt'), root);
  assert.strictEqual(judge(payload, { CLAUDE_PROJECT_DIR: root }), null);
});

test('shell: commands that name an OS temp location are blocked', () => {
  const blocked = [
    'node build.js > /tmp/out.log',
    'cp a.txt /tmp/',
    'cd /tmp && ls',
    'mkdir /var/tmp/x',
    'echo hi > "$TMPDIR/x.txt"',
    'echo hi > ${TEMP}/x.txt',
    'F=$(mktemp) && echo $F',
    'mktemp -d',
    'cp a.txt C:\\Users\\me\\AppData\\Local\\Temp\\claude\\s\\1\\scratchpad\\a.txt',
    'cd ~/AppData/Local/Temp; echo 1 > a',
    'python -c "import tempfile; print(tempfile.mkdtemp())"',
    'node -e "require(\'fs\').writeFileSync(require(\'os\').tmpdir()+\'/a\',\'1\')"',
    'git -C D:/x commit -m "msg" && cp a.txt /tmp/a.txt',
    'git worktree add /tmp/wt -b x',
    "node - <<'EOF'\nconst os = require('os');\nrequire('fs').writeFileSync(os.tmpdir() + '/a', '1');\nEOF",
  ];
  for (const c of blocked) assert.match(judge(shell(c), ENV) || '', /^BLOCKED: /, c);
  const ps = [
    'Set-Content -Path "$env:TEMP\\x.txt" -Value 1',
    'New-Item "$env:LOCALAPPDATA\\Temp\\x.txt"',
    'New-TemporaryFile',
    '[System.IO.Path]::GetTempPath()',
    'Copy-Item a.txt %TEMP%\\a.txt',
  ];
  for (const c of ps) assert.match(judge(shell(c, 'PowerShell'), ENV) || '', /^BLOCKED: /, c);
});

test('shell: reading, searching and commit messages may mention a temp location', () => {
  const allowed = [
    'rg "os.tmpdir" dev/app | head -5',
    'grep -rn mktemp .claude',
    'git grep -n "/tmp/" -- src',
    'git -C D:/x commit -m "stop writing to /tmp"',
    'git -C D:/x commit --message="no more mktemp" -q',
    'cat C:/Users/me/AppData/Local/Temp/tool/out.txt',
    'ls /var/tmp/x',
    'tail -n 20 /tmp/build.log 2>/dev/null',
    'cat /tmp/build.log > tmp/logs/build.log',
  ];
  for (const c of allowed) assert.strictEqual(judge(shell(c), ENV), null, c);
  assert.strictEqual(judge(shell('Get-Content "$env:TEMP\\a.txt" | Select-String error', 'PowerShell'), ENV), null);
});

test('shell: a pull request title or body may mention a temp location', () => {
  const body = 'Also catches tmpdir() calls and the $env:LOCALAPPDATA\\Temp form; never writes to /tmp.';
  const allowed = [
    'gh pr create --title "stop using /tmp" --body "' + body + '"',
    'gh pr edit 2 --repo o/r --body "$(cat <<\'EOF\'\n## Fixes\n- ' + body + '\nEOF\n)"',
    'gh pr comment 3 -b "mktemp is gone"',
  ];
  for (const c of allowed) assert.strictEqual(judge(shell(c), ENV), null, c);
  assert.match(judge(shell('gh run download 5 -D /tmp/artifacts'), ENV) || '', /^BLOCKED: /);
});

test('shell: a read-only command whose output is redirected into a temp location is blocked', () => {
  assert.match(judge(shell('cat notes.md > /tmp/notes.md'), ENV) || '', /^BLOCKED: /);
  assert.match(judge(shell('git -C D:/x log --oneline >> "$TMPDIR/log.txt"'), ENV) || '', /^BLOCKED: /);
  assert.match(judge(shell('Get-Content a.txt > $env:TEMP\\a.txt', 'PowerShell'), ENV) || '', /^BLOCKED: /);
});

test('shell: workspace tmp and ordinary commands are allowed', () => {
  const allowed = [
    'node build.js > tmp/out.log',
    'node build.js > ./tmp/out.log',
    'mkdir -p ' + ROOT + '/tmp/probe && ls ' + ROOT + '/tmp/probe',
    'ls "' + ROOT + '/tmp"',
    'git -C ' + ROOT + ' status',
    'node --test ".claude/hooks/lib/*.test.js"',
    'rm -rf tmp/probe',
    'echo $TEMPLATE_DIR',
  ];
  for (const c of allowed) assert.strictEqual(judge(shell(c), ENV), null, c);
  assert.strictEqual(judge(shell('Remove-Item -Recurse -Force tmp\\probe', 'PowerShell'), ENV), null);
});

test('shell: a workspace under the temp directory may name its own paths', () => {
  const root = norm(path.join(OS_TMP, 'fixture-root'));
  const payload = { tool_name: 'Bash', cwd: root, tool_input: { command: 'ls "' + root + '/tmp/probe"' } };
  assert.strictEqual(judge(payload, { CLAUDE_PROJECT_DIR: root }), null);
});

test('other tools and empty input are ignored', () => {
  assert.strictEqual(judge({ tool_name: 'Read', tool_input: { file_path: '/tmp/x' } }, ENV), null);
  assert.strictEqual(judge({ tool_name: 'Write', tool_input: {} }, ENV), null);
  assert.strictEqual(judge({ tool_name: 'Bash', tool_input: {} }, ENV), null);
});

test('CLI: exit 2 with the reason on stderr when blocked, exit 0 otherwise, never throws on bad input', () => {
  const run = (input) =>
    spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT } });
  const blocked = run(JSON.stringify(file('Write', path.join(OS_TMP, 'x.txt'))));
  assert.strictEqual(blocked.status, 2);
  assert.match(blocked.stderr, /^BLOCKED: Write into the OS temp directory/);
  assert.strictEqual(run(JSON.stringify(file('Write', ROOT + '/tmp/x.txt'))).status, 0);
  assert.strictEqual(run('not json').status, 0);
});
