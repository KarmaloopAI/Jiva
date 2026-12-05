/**
 * Run one shell command so that it can really be stopped.
 *
 * `exec()` can only signal the shell it started. Anything the shell started
 * (`npm test` → node → …) kept running after a stop or a timeout and, because it
 * held the output pipes open, kept the tool call waiting until it finished on its
 * own. Here the command gets its own process group, and stop and timeout end the
 * whole group.
 */

import { spawn, type ChildProcess } from 'child_process';

export interface ShellRunOptions {
  cwd: string;
  timeoutMs: number;
  /** Raw bytes kept per stream before the command is ended. */
  maxBytes: number;
  signal?: AbortSignal;
  /** How long the group gets to exit after SIGTERM before SIGKILL. */
  killGraceMs?: number;
}

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  /** Exit code, or null when the command was ended by a signal or never started. */
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stopped: boolean;
  overflowed: boolean;
  spawnError?: string;
}

const isWindows = process.platform === 'win32';
/** Process groups (Windows: root PIDs) of commands still running. */
const running = new Set<number>();
let exitHookInstalled = false;

/** True while any process of the group is alive. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(isWindows ? pid : -pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalTree(proc: ChildProcess, sig: NodeJS.Signals): void {
  if (!proc.pid) return;
  if (isWindows) {
    // /T takes the children with it; there is no gentler signal to send first.
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {
      try { proc.kill(); } catch { /* already gone */ }
    });
    return;
  }
  try {
    process.kill(-proc.pid, sig);
  } catch {
    try { proc.kill(sig); } catch { /* already gone */ }
  }
}

/** SIGTERM the whole group, then SIGKILL whatever is left. Resolves when it is gone. */
async function killTree(proc: ChildProcess, graceMs: number): Promise<void> {
  const pid = proc.pid;
  if (!pid) return;
  signalTree(proc, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (groupAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (groupAlive(pid)) signalTree(proc, 'SIGKILL');
}

/** A host that exits mid-command must not leave the command running. */
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const pid of running) {
      try {
        if (isWindows) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, detached: true });
        else process.kill(-pid, 'SIGKILL');
      } catch { /* already gone */ }
    }
  });
}

export function runShellCommand(command: string, options: ShellRunOptions): Promise<ShellRunResult> {
  const { cwd, timeoutMs, maxBytes, signal, killGraceMs = 1000 } = options;
  const empty = { stdout: '', stderr: '', code: null, signal: null, timedOut: false, overflowed: false };
  if (signal?.aborted) return Promise.resolve({ ...empty, stopped: true });

  return new Promise<ShellRunResult>((resolve) => {
    let proc: ChildProcess;
    try {
      proc = spawn(command, {
        cwd,
        env: { ...process.env },
        shell: isWindows ? 'powershell.exe' : true,
        // Its own process group, so the whole tree can be signalled at once.
        detached: !isWindows,
        // Without this, every command spawns a visible console window on
        // Windows (Node's child_process default) that flashes on screen for
        // the command's duration. No-op on macOS/Linux.
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ...empty, stopped: false, spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }

    const pid = proc.pid;
    if (pid) {
      installExitHook();
      running.add(pid);
    }

    const chunks: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    const state = { timedOut: false, stopped: false, overflowed: false };
    let exited = false;
    let finished = false;
    let ending = false;

    const finish = (code: number | null, sig: NodeJS.Signals | null, spawnError?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (pid) running.delete(pid);
      resolve({
        stdout: Buffer.concat(chunks.stdout).toString('utf-8'),
        stderr: Buffer.concat(chunks.stderr).toString('utf-8'),
        code,
        signal: sig,
        ...state,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    /** End the command now: kill the tree, stop waiting for the pipes. */
    const end = () => {
      if (ending || finished) return;
      ending = true;
      void killTree(proc, killGraceMs).then(() => {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        finish(proc.exitCode, proc.signalCode);
      });
    };

    const onAbort = () => {
      state.stopped = true;
      end();
    };

    const timer = setTimeout(() => {
      state.timedOut = true;
      if (!exited) {
        end();
        return;
      }
      // The shell has finished but something it started in the background still
      // holds the pipes: stop listening and leave that process alone.
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      finish(proc.exitCode, proc.signalCode);
    }, timeoutMs);

    for (const name of ['stdout', 'stderr'] as const) {
      proc[name]?.on('data', (chunk: Buffer) => {
        if (state.overflowed) return;
        const room = maxBytes - sizes[name];
        chunks[name].push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        sizes[name] += chunk.length;
        if (sizes[name] > maxBytes) {
          state.overflowed = true;
          end();
        }
      });
    }

    proc.on('error', (error) => finish(null, null, error.message));
    proc.on('exit', () => { exited = true; });
    // 'close' = exited and both pipes drained. While ending, killTree finishes instead.
    proc.on('close', (code, sig) => { if (!ending) finish(code, sig); });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
