import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The shell MCP server writes `mcp-shell.log` into the folder it is started in, so
 * start it in ~/.jiva/logs instead of the user's project. Where its commands run is
 * unaffected (it uses $HOME unless a call names a folder). Other servers inherit
 * our folder.
 */
export function mcpServerCwd(args: string[], home: string = homedir()): string | undefined {
  if (!args.some((arg) => /^@mkusaka\/mcp-shell-server(@|$)/.test(arg))) return undefined;
  const logs = join(home, '.jiva', 'logs');
  try {
    mkdirSync(logs, { recursive: true });
    return logs;
  } catch {
    return tmpdir();
  }
}
