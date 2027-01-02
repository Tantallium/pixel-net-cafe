import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Config } from '@pixel-net-cafe/config';
import type { TurnEvents } from './events.js';
import { permissions } from './actions.js';

const inheritedKeys = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'PROGRAMDATA', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USER', 'USERNAME', 'SHELL',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME', 'LC_MONETARY',
  'NODE_OPTIONS', 'NO_COLOR', 'FORCE_COLOR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'CODEX_HOME', 'GEMINI_CLI_HOME',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT_ID', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_TERMINAL_PROMPT', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH',
]);

const envKey = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;

export function childEnvironment(overrides: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = envKey(key);
    if (inheritedKeys.has(name)) env[name] = value;
  }
  for (const [key, value] of Object.entries(overrides)) env[envKey(key)] = value;
  return env;
}

export async function stopTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const finish = (err?: Error) => {
      clearTimeout(deadline);
      child.off('close', closed);
      child.off('message', onMessage);
      if (err) reject(err); else resolve();
    };
    const closed = () => finish();
    const onMessage = (msg: { stopError?: string }) => {
      if (msg.stopError) finish(new Error(msg.stopError));
    };
    const deadline = setTimeout(() => {
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000, env: childEnvironment() },
          error => finish(error ?? undefined));
      } else {
        // The supervisor owns the detached process group and kills it on IPC disconnect.
        if (child.connected) child.disconnect();
        finish(new Error('等待 Worker 进程树关闭超时'));
      }
    }, 5000);
    child.once('close', closed);
    child.on('message', onMessage);
    if (child.connected) child.send!({ stop: true }, err => {
      if (err && child.connected) finish(err);
    });
  });
}

export function turnArgs(c: Config, cwd: string, model: string, effort: string, external: string | null) {
  return ['-C',cwd,'-m',model,'-a','never',...permissions,
    '-c','forced_login_method="chatgpt"','-c','model_reasoning_effort=' + JSON.stringify(effort),
    '-c','web_search="disabled"', '--disable','plugins','--disable','shell_tool','--disable','multi_agent',
    '-c','mcp_servers={}', ...(c.preferMxc ? ['-c','features.prefer_mxc=true']
      : process.platform === 'win32' ? ['-c','windows.sandbox="elevated"'] : []),
    'exec', ...(external ? ['resume'] : []), '--ignore-user-config','--ignore-rules','--skip-git-repo-check','--json', ...(external ? [external] : []), '-'];
}

export function runSupervised(c: Config, cwd: string, exe: string, args: string[], input: string,
  desktop: boolean, onChild: (child?: ChildProcess) => void, status: (payload: unknown) => void, events?: TurnEvents) {
  const env = childEnvironment(c.codexHome ? { CODEX_HOME: c.codexHome } : undefined);
  if (desktop && process.platform === 'win32' && c.windowsDesktop) {
    if (!c.desktopLauncher) throw new Error('缺少 PIXEL_NET_CAFE_DESKTOP_LAUNCHER');
    const spec = { executable: exe, args, cwd, desktop: c.windowsDesktop };
    exe = 'pwsh.exe';
    args = ['-NoProfile','-File',c.desktopLauncher,'-LaunchSpec',Buffer.from(JSON.stringify(spec)).toString('base64')];
  }
  const supervisor = fileURLToPath(new URL('../../../scripts/worker-supervisor.mjs', import.meta.url));
  const child = spawn(process.execPath, [supervisor], { cwd, env, windowsHide: true, stdio: ['pipe','pipe','pipe','ipc'] });
  onChild(child);
  return new Promise<string>((accept, reject) => {
    let failure: Error | undefined, output = '', stderr = '';
    child.on('error', err => { failure ??= err; });
    let pid: number | null = null;
    child.on('message', (msg: { pid?: number }) => {
      if (msg.pid) { pid = msg.pid; status({ runtime: 'process.started', pid }); }
    });
    child.send({ exe, args }, err => { if (err) failure ??= err; });
    child.stderr!.on('data', data => { stderr = (stderr + data).slice(-1200); });
    if (events) {
      const consume = (chunk?: Buffer) => {
        if (failure) return;
        try { if (chunk) events.write(chunk); else events.flushLine(); }
        catch (err) { failure = err as Error; void stopTree(child).catch(() => {}); }
      };
      child.stdout!.on('data', consume).once('end', consume);
    } else {
      child.stdout!.setEncoding('utf8').on('data', data => { output = (output + data).slice(-32000); });
    }
    child.stdin!.on('error', err => { if ((err as NodeJS.ErrnoException).code !== 'EPIPE') failure ??= err; });
    child.once('close', async (code, signal) => {
      onChild(undefined);
      try {
        await events?.finishReceipt();
        status({ runtime: 'process.exited', pid, code, signal });
      } catch (error) { failure ??= error as Error; }
      if (failure) reject(failure);
      else if (code !== 0 || events?.failure) reject(new Error(events?.failure ?? ('进程退出 ' + (code ?? signal) + ' ' + stderr)));
      else if (events && !events.completed) reject(new Error('Codex 缺少 turn.completed 回执'));
      else accept(output);
    });
    child.stdin!.end(input);
  });
}
