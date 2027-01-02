/**
 * Saved permission rules (config `permissions`): tool names, with `*` for any
 * run of characters. A denied tool is neither offered nor run; an allowed one
 * is not asked about under `--ask`. Rules name tools only: a pattern over shell
 * command text would be easy to get around, so it is refused, not half-applied.
 */
import { z } from 'zod';

const rule = z.string().regex(/^[A-Za-z0-9_.*-]+$/, 'a rule is a tool name, optionally with *');

export const PermissionsSchema = z.strictObject({
  allow: z.array(rule).optional(),
  deny: z.array(rule).optional(),
});

export type Permissions = z.infer<typeof PermissionsSchema>;

/** Code mode's own tools. Every other tool is an MCP tool, named `server__tool`. */
const BUILT_IN = ['read_file', 'edit_file', 'write_file', 'glob', 'grep', 'bash', 'spawn_code_agent', 'ask_user'];

export function matchesRule(rules: readonly string[] | undefined, tool: string): boolean {
  return !!rules?.some(r => new RegExp(`^${r.replace(/\./g, '\\.').replace(/\*+/g, '.*')}$`).test(tool));
}

/** Rules that can never match, e.g. `shell_exec` without its server. */
export function unmatchableRules(rules: readonly string[]): string[] {
  return rules.filter(r => !r.includes('__') && !r.includes('*') && !BUILT_IN.includes(r));
}
