/**
 * Platform-specific utility functions
 */

/**
 * Returns the default filesystem allowed path for the MCP filesystem server
 * based on the current platform.
 *
 * - Windows: C:\Users
 * - macOS:   /Users
 * - Linux:   /home
 */
export function getDefaultFilesystemAllowedPath(): string {
  switch (process.platform) {
    case 'win32':
      return 'C:\\Users';
    case 'darwin':
      return '/Users';
    default:
      // Linux and other Unix-like systems use /home
      return '/home';
  }
}

/**
 * The npx spec for the filesystem MCP server. Pinned to the 2.x line so a new
 * major version cannot change behaviour under users who run it through
 * `npx -y`. 2.x needs Node 22 or newer.
 */
export const FILESYSTEM_MCP_PACKAGE = '@modelcontextprotocol/server-filesystem@2';

/** The default shell MCP server, pinned so a new publish cannot change what `npx -y` runs. */
export const SHELL_MCP_PACKAGE = '@mkusaka/mcp-shell-server@0.1.1';
