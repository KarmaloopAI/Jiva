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

/**
 * Arguments for a shell_exec call, so it runs in the workspace. The server runs in
 * $HOME when a call names no folder and refuses folders outside it, so a workspace
 * outside $HOME is left alone. Its -w flag is not used: the server exits on it
 * when SHELL is unset.
 */
export function shellCallArgs(
  args: Record<string, any>,
  workspace: string,
  home: string = homedir(),
): Record<string, any> {
  const fromHome = relative(home, resolve(workspace));
  if (fromHome.startsWith('..') || isAbsolute(fromHome)) return args;
  return { ...args, workingDir: resolve(workspace, args?.workingDir || '.') };
}
