const path = require("node:path");

// An unnamed, non-inheritable job handle lives only in the supervisor. Join
// that process to the job before it starts any project code. The OS closes
// the handle when the supervisor exits (including taskkill): descendants are
// reaped even if an intermediate launcher has already exited or detached.
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BuildJob {
  [StructLayout(LayoutKind.Sequential)]
  private struct Limits {
    public long ProcessTime, JobTime;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
    public uint ActiveProcesses;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, uint info, ref Limits limits, uint size);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

  public static bool Join() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Limits limits = new Limits { LimitFlags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    return job != IntPtr.Zero &&
      SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Limits))) &&
      AssignProcessToJobObject(job, GetCurrentProcess());
  }
}
'@
  if (-not [BuildJob]::Join()) { exit 125 }
  $spec = New-Object System.Diagnostics.ProcessStartInfo
  $spec.FileName = $env:LOOPFORGE_BUILD_PROGRAM
  $spec.Arguments = $env:LOOPFORGE_BUILD_ARGUMENTS
  $env:LOOPFORGE_BUILD_PROGRAM = $null
  $env:LOOPFORGE_BUILD_ARGUMENTS = $null
  $spec.UseShellExecute = $false
  $spec.CreateNoWindow = $true
  $spec.RedirectStandardOutput = $true
  $spec.RedirectStandardError = $true
  $build = [System.Diagnostics.Process]::Start($spec)
  $stdout = $build.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
  $stderr = $build.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
  $build.WaitForExit()
  # A grandchild may still hold a pipe. Don't let it postpone closing the job.
  [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]] @($stdout, $stderr), 250) | Out-Null
  exit $build.ExitCode
} catch { exit 125 }
`;

function windowsJob(command, env) {
  const system = path.join(process.env.SystemRoot, "System32");
  const node = /^node(?:\.exe)?(?:\s+|$)/i.exec(command);
  return {
    file: path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", supervisor],
    env: {
      ...env,
      // Only the operator's trusted package command is passed to cmd.exe.
      // Project command text is never interpolated into the supervisor code.
      LOOPFORGE_BUILD_PROGRAM: node ? process.execPath : path.join(system, "cmd.exe"),
      LOOPFORGE_BUILD_ARGUMENTS: node ? command.slice(node[0].length) : `/d /s /c "${command}"`
    }
  };
}

module.exports = {windowsJob};
