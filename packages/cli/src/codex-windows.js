// Native Codex command hook. Filter by the process cwd before loading the CLI
// or parsing any input. The receiver independently checks the event cwd/repoId.
const {execFile} = require('node:child_process');
const {realpath} = require('node:fs/promises');
const path = require('node:path');
const {promisify} = require('node:util');

async function launch([common,...args]) {
  // A misconfigured host can launch an interactive console instead of piping
  // the hook payload. Never leave a reader waiting on the user's keyboard.
  if (process.stdin.isTTY) return;
  const cwd = process.cwd();
  // Windows searches the working directory for executables. Never resolve
  // git.exe from the repository in which a user hook happened to fire.
  process.chdir(__dirname);
  for (const key of ['GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE','GIT_COMMON_DIR']) delete process.env[key];
  try {
    const {stdout} = await promisify(execFile)('git.exe',['-C',cwd,'-c','core.fsmonitor=false',
      'rev-parse','--path-format=absolute','--git-common-dir'],{windowsHide:true,timeout:2000});
    if (path.relative(common,await realpath(stdout.trimEnd())) !== '') return process.stdin.resume();
  } catch {
    // Not a checkout, or its identity cannot be established.
    return process.stdin.resume();
  }
  process.exitCode = await require('./index').main(args);
}

if (require.main === module) launch(process.argv.slice(2));
