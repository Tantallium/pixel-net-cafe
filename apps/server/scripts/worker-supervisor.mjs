// The Windows job handle lives in this supervisor. The kernel closes it (and
// kills remaining job members) even when the launcher or backend exits first.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';

const exec = promisify(execFile);
async function ownWindowsJob() {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class WorkerJob {
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] data, uint length);
  [DllImport("kernel32", SetLastError=true)] static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Attach(IntPtr supervisor) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null), copy;
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, (uint)limits.Length)
        || !DuplicateHandle(new IntPtr(-1), job, supervisor, out copy, 0, false, 2)
        || !AssignProcessToJobObject(job, supervisor)) throw new Win32Exception();
  }
}
'@
[WorkerJob]::Attach([System.Diagnostics.Process]::GetProcessById(${process.pid}).Handle)`;
  await exec(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
}

let child, starting = false, stopping;
function stop() {
  if (!child?.pid) return;
  stopping ??= (async () => {
    try {
      if (process.platform === 'win32')
        await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        process.stderr.write('进程树停止失败：' + error.message + '\n');
        if (process.platform === 'win32') process.exit(1); // Closing the job reaps its members.
        if (error.code !== 'ESRCH') {
          stopping = undefined;
          if (process.connected) process.send({ stopError: error.message });
          else setTimeout(stop, 500);
        }
      }
    }
  })();
  return stopping;
}
process.on('disconnect', () => { if (child) void stop(); else process.exit(1); });
process.on('message', async message => {
  if (message.stop) { if (child) void stop(); else process.exit(1); return; }
  if (starting) return;
  starting = true;
  try {
    if (process.platform === 'win32') await ownWindowsJob();
    child = spawn(message.exe, message.args, { stdio: 'inherit', windowsHide: true, detached: process.platform !== 'win32' });
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exit(1);
  }
  child.once('spawn', () => {
    if (process.connected) process.send({ pid: child.pid }, () => {});
    else void stop();
  });
  child.once('error', error => process.stderr.write(error.message + '\n'));
  child.once('close', async code => {
    if (process.platform !== 'win32' || stopping) await stop();
    process.exit(code === null || code < 0 ? 1 : code);
  });
});
