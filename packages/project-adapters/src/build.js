const crypto = require("node:crypto");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { harnessProcessEnv, terminateHarnessProcess } = require("@loopforge/core");
const { windowsJob } = require("./windows-job");

const windows = process.platform === "win32";
const buildCodes = Object.freeze({
  BUILD_FAILED: "BUILD_FAILED", BUILD_TIMEOUT: "BUILD_TIMEOUT", CANCELLED: "CANCELLED",
  BUILD_CLEANUP_FAILED: "BUILD_CLEANUP_FAILED", BUILD_ISOLATION_FAILED: "BUILD_ISOLATION_FAILED"
});

function error(code, details) {
  return Object.assign(new Error(code), { code, details });
}

function markedEnv(root, options) {
  const env = harnessProcessEnv({
    runId: options.harnessRunId ?? options.runId ?? options.env?.HARNESS_RUN_ID ??
      process.env.HARNESS_RUN_ID ?? `build-${crypto.randomUUID()}`,
    worktreeId: options.harnessWorktreeId ?? options.worktreeId ?? options.env?.HARNESS_WORKTREE_ID ??
      process.env.HARNESS_WORKTREE_ID ?? crypto.createHash("sha256").update(fs.realpathSync(root)).digest("hex"),
    env: options.env
  });
  // Windows folds env names and Node takes the first spelling in sorted order.
  if (windows) for (const key of Object.keys(env)) {
    if (/^(HARNESS_(RUN|WORKTREE)_ID|LOOPFORGE_BUILD_(PROGRAM|ARGUMENTS))$/i.test(key) &&
        key !== "HARNESS_RUN_ID" && key !== "HARNESS_WORKTREE_ID") delete env[key];
  }
  return env;
}

// detached:true creates a new POSIX process group. The group can outlive its
// leader, including on a successful build that inadvertently launched a server.
async function stopGroup(pid) {
  try {
    process.kill(-pid, "SIGTERM");
    await delay(100);
    process.kill(-pid, "SIGKILL");
    return true;
  } catch (failure) { return failure.code === "ESRCH"; }
}

async function stopTree(child) {
  const result = await terminateHarnessProcess(child.pid, 1).catch(() => ({ terminated: false }));
  if (!windows) return stopGroup(child.pid);
  if (result.terminated || child.exitCode !== null || child.signalCode !== null) return true;
  // taskkill can be restricted. Closing just our owned supervisor's handle
  // also closes the kill-on-close job and removes any orphaned descendants.
  try { return child.kill("SIGKILL"); } catch { return false; }
}

async function runBuild(project, options) {
  const { projectRoot: cwd, packageManager } = project;
  const command = options.command ?? `${packageManager} run build`;
  const { timeoutMs = 120000, signal } = options;
  if (signal?.aborted) throw error("CANCELLED");
  if ((signal && !(signal instanceof AbortSignal)) || typeof command !== "string" ||
      !command.trim() || /[\0\r\n]/.test(command) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw error("BUILD_FAILED");

  let child;
  try {
    const env = markedEnv(cwd, options);
    // The build command is selected only by the trusted project operator.
    const [file, ...args] = command.trim().split(/\s+/);
    const spec = windows ? windowsJob(command.trim(), env) : { file, args, env };
    child = spawn(spec.file, spec.args, {
      cwd, env: spec.env, detached: !windows, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    });
  } catch { throw error("BUILD_FAILED"); }

  return new Promise((resolve, reject) => {
    // Build arguments and logs often contain arbitrary secret values. Drain
    // both pipes but put only counts and a known Node version in the receipt.
    let stdoutBytes = 0, stderrBytes = 0, version = "";
    const versionCheck = /^node (?:--version|-v)$/.test(command);
    child.stdout.on("data", chunk => {
      stdoutBytes += chunk.length;
      if (versionCheck && stdoutBytes <= 128) version += chunk.toString();
    });
    child.stderr.on("data", chunk => { stderrBytes += chunk.length; });
    let failure, cleanup, exited = false;
    const interrupt = code => {
      if (exited || cleanup || !child.pid) return;
      failure = code;
      cleanup = stopTree(child);
      cleanup.then(ok => { if (!ok) reject(error("BUILD_CLEANUP_FAILED")); });
    };
    const cancel = () => interrupt("CANCELLED");
    const timer = setTimeout(() => interrupt("BUILD_TIMEOUT"), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const finish = () => {
      exited = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    child.once("error", () => {
      failure ??= windows && !child.pid ? "BUILD_ISOLATION_FAILED" : "BUILD_FAILED";
      if (!child.pid) finish();
    });
    child.once("exit", () => {
      finish();
      // Don't wait for close: orphaned POSIX descendants can hold pipes open.
      if (!windows) cleanup ??= stopGroup(child.pid);
    });
    child.once("close", async exitCode => {
      finish();
      if (cleanup && !await cleanup) return reject(error("BUILD_CLEANUP_FAILED"));
      const details = { exitCode, stdoutBytes, stderrBytes };
      if (failure) return reject(error(failure, details));
      if (exitCode !== 0) {
        return reject(error(windows && exitCode === 125 ? "BUILD_ISOLATION_FAILED" : "BUILD_FAILED", details));
      }
      const stdout = stdoutBytes <= 128 && version.trim() === process.version ? version : "";
      const safe = versionCheck || /^(npm|pnpm|yarn) run build$/.test(command);
      resolve({ ok: true, command: safe ? command : "[custom build]", stdout, stderr: "", ...details });
    });
  });
}

module.exports = { runBuild, buildCodes };
