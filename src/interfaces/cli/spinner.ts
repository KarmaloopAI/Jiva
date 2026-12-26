import ora, { type Options, type Ora } from 'ora';

/**
 * ora, not animated on a terminal that reports 0 columns (some pseudo-terminals
 * do): it divides by the width, and clearing the spinner then never ends.
 */
export function createSpinner(options: Options): Ora {
  const stream = (options.stream ?? process.stderr) as Partial<NodeJS.WriteStream>;
  return ora(stream.columns === 0 ? { ...options, isEnabled: false } : options);
}
