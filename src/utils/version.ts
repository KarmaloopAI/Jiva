import { readFileSync } from 'node:fs';

/** The installed jiva-core version; 'unknown' when package.json cannot be read (bundled builds). */
export const JIVA_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')).version;
  } catch {
    return 'unknown';
  }
})();
