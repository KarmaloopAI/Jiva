import { sep } from 'node:path';
import { visible } from '../../core/approval.js';

/** The argument that says most about a call, best first. */
const TELLING_ARGS = ['command', 'pattern', 'query', 'path', 'file_path', 'url', 'persona'];
const BUILT_IN = /^(filesystem|mcp-shell-server)__/;

/** One line for one tool call, as `jiva chat` shows it. */
export function toolLine(name: string, args: Record<string, unknown>, workspaceDir: string, columns = 80): string {
  const text = (value: unknown): string => {
    if (Array.isArray(value)) return value.join(' ');
    if (typeof value !== 'string') return '';
    if (value === workspaceDir) return '.';
    return value.startsWith(workspaceDir + sep) ? value.slice(workspaceDir.length + 1) : value;
  };
  const key = TELLING_ARGS.find(k => text(args?.[k]));
  let detail = key ? text(args[key]) : '';
  if ((key === 'pattern' || key === 'query') && text(args.path) && text(args.path) !== '.') {
    detail += ` in ${text(args.path)}`;
  }
  const line = visible(`  → ${name.replace(BUILT_IN, '')} ${detail}`.replace(/\s*\n\s*/g, ' ').trimEnd());
  const width = Math.max(20, (columns || 80) - 1);
  return line.length > width ? `${line.slice(0, width - 1)}…` : line;
}
