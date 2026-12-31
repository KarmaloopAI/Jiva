import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

const SHELL_SERVER = /^@mkusaka\/mcp-shell-server(@|$)/;

/**
 * The shell MCP server writes `mcp-shell.log` into the folder it is started in, so
 * start it in ~/.jiva/logs instead of the user's project. Where its commands run is
 * unaffected (see shellCallArgs). Other servers inherit our folder.
 */
export function mcpServerCwd(args: string[], home: string = homedir()): string | undefined {
  if (!args.some((arg) => SHELL_SERVER.test(arg))) return undefined;
  const logs = join(home, '.jiva', 'logs');
  try {
    mkdirSync(logs, { recursive: true });
    return logs;
  } catch {
    return tmpdir();
  }
}

/** True for the shell server, unless its configuration already chooses a working folder. */
export function takesWorkspace(args: string[]): boolean {
  return args.some((arg) => SHELL_SERVER.test(arg)) && !args.some((arg) => /^(-w|--working-dir)/.test(arg));
}

// The same test the shell server applies to a workingDir against $HOME.
function isInside(parent: string, dir: string): boolean {
  const path = relative(parent, dir);
  return !path.startsWith('..') && !isAbsolute(path);
}

/**
 * Arguments for a shell_exec call, so it runs in the workspace. The server runs in
 * $HOME when a call names no folder and refuses a workingDir outside it, so for a
 * workspace elsewhere the command changes folder itself (not on Windows, where the
 * command is left alone). The server's -w flag is not used: the server exits on it
 * when SHELL is unset.
 */
export function shellCallArgs(
  args: Record<string, any>,
  workspace: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): Record<string, any> {
  const root = resolve(workspace);
  const target = resolve(root, args?.workingDir || '.');
  if (isInside(home, root) || isInside(home, target)) return { ...args, workingDir: target };
  if (platform === 'win32' || typeof args?.command !== 'string') return args;
  // Elsewhere outside $HOME: let the server refuse it, as it would by name.
  // fish reads backslashes inside single quotes, so such a path cannot be quoted for every shell.
  if (!isInside(root, target) || target.includes('\\')) return { ...args, workingDir: target };
  const { workingDir: _, ...rest } = args;
  const quoted = `'${target.replace(/'/g, `'\\''`)}'`;
  return { ...rest, command: `cd ${quoted} || exit 1\n${args.command}` };
}
