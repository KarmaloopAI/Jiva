/**
 * `jiva` on its own, and `jiva --code` (options without a command), mean
 * `jiva chat`. Commander has no default command that also takes the
 * subcommand's options, so the command is inserted before parsing.
 */

const ROOT_FLAGS = new Set(['-h', '--help', '-V', '--version']);

export function argvWithDefaultCommand(args: string[]): string[] {
  if (args.length === 0) return ['chat'];
  const first = args[0];
  if (first.startsWith('-') && !ROOT_FLAGS.has(first)) return ['chat', ...args];
  return args;
}
