# MCP Servers

Jiva connects to tools through the Model Context Protocol (MCP). An MCP server is a separate
process that exposes tools (file operations, browser automation, database queries, anything a
server author has built), and Jiva's agent calls those tools the same way it calls its built-in
ones. This guide covers how servers are configured in each execution mode, how to add your own,
and how Jiva schedules MCP tool calls.

## What an MCP server gives you

The agent is only as capable as the tools it can call. Out of the box Jiva ships with one MCP
server enabled:

- **filesystem** - read, write, search and move files in your user folders (`/Users` on macOS, `/home` on Linux, `C:\Users` on Windows by default).

Everything else is one config entry away. Popular servers include:

- **Playwright** (`@playwright/mcp`) - browser automation, web scraping, screenshots.
- **Desktop Commander** (`desktop-commander`) - shell commands and process management.
- **GitHub** (`@modelcontextprotocol/server-github`) - issues, pull requests, repos.
- Any server from the community catalog: [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers).

## How servers are configured per mode

Jiva has two execution modes and they load MCP servers differently.

### General mode (Manager + Worker)

In general mode every configured MCP server starts with the session, and the Worker agent gets
its tools. The setup wizard (`jiva setup`) configures **filesystem** by default and offers
**playwright** as an option.

### Code mode (single loop with LSP)

Code mode does not load all MCP servers by default: too many tools bloat the model's context.
You opt in explicitly, either per invocation or per server:

```bash
# Per invocation: pass server names, comma-separated
jiva chat --code --mcp browser
jiva chat --code --mcp browser,postgres
```

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp"],
      "codeMode": true
    }
  }
}
```

When MCP servers are active in code mode, their tool names (for example `browser__screenshot`)
appear in the startup banner and in the agent's system prompt. HTTP code-mode sessions start no
MCP servers.

## Adding a server

The interactive way:

```bash
jiva config
# MCP Servers > Add Server
# Name: playwright  Command: npx  Args: @playwright/mcp@latest
```

Or edit the config file directly:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp"],
      "enabled": true
    }
  }
}
```

Set `"enabled": false` to keep a server configured but not started. `jiva config > MCP Servers`
also lists servers and their status, and removes servers.

## How Jiva schedules MCP tool calls

Two details matter when you add servers that touch the same files or services.

**Access classes.** Jiva maps each MCP tool's annotations to an access class: a tool that
declares `readOnlyHint: true` is treated as a read of the whole workspace; any other MCP tool is
treated as exclusive. Reads can run in parallel with each other; exclusive tools run alone. A
server that marks its write tools correctly gets better parallelism.

**Concurrency.** MCP tool calls are scheduled like other slow tools: they run while the model
thinks or other independent tools run, and a `stop()` cancels queued and running MCP calls along
with everything else in the turn.

In code mode, servers marked `codeMode: true` (or passed via `--mcp`) are the only ones started,
which keeps the tool list small enough for the single-loop engine.

## Troubleshooting

- **Request payload too large.** Too many MCP servers means too many tool definitions in the
  prompt. Disable the servers you do not need for the task (`enabled: false`), or in code mode
  start only what the task needs with `--mcp`.
- **Server does not appear.** Run `jiva config > MCP Servers > List Servers` to check it is
  configured and enabled. In code mode, remember the server only starts if it is marked
  `codeMode: true` or passed with `--mcp`.
- **Tool names have a prefix.** In code mode MCP tools are namespaced by server name, for
  example `browser__screenshot`. Use the prefixed name.

## Related pages

- [Configuration](CONFIGURATION.md) - the full config file, including `mcpServers`.
- [Execution Modes](EXECUTION_MODES.md) - general mode vs code mode.
- [Tool Execution](../reference/TOOL_EXECUTION.md) - the scheduler, access classes and parallelism.
