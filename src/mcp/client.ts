/**
 * MCP Client Implementation
 *
 * Manages connections to MCP servers and provides tool discovery/execution.
 */

import { checkShellCommand, isShellToolName } from '../core/process-guard.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  CallToolResultSchema,
  ListToolsResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { MCPError, ToolDeclinedError } from '../utils/errors.js';
import { AbortedError, currentAbortSignal, linkedController, throwIfAborted } from '../core/abort.js';
import { logger } from '../utils/logger.js';
import { declinedMessage, deniedMessage, type Approver } from '../core/approval.js';
import { matchesRule } from '../core/permissions.js';
import { Tool } from '../models/base.js';
import { mcpServerCwd, shellCallArgs, takesWorkspace } from './server-cwd.js';

export interface MCPServerConnection {
  name: string;
  client: Client;
  transport: StdioClientTransport | SSEClientTransport;
  tools: Tool[];
  takesWorkspace?: boolean;
}

export class MCPClient {
  private connections: Map<string, MCPServerConnection> = new Map();
  private workspace?: string;

  /** The folder shell commands run in when a call does not name one. */
  setWorkspace(dir: string): void {
    this.workspace = dir;
  }

  /**
   * Connect to an MCP server (stdio-based)
   */
  async connect(
    name: string,
    command: string,
    args: string[] = [],
    env?: Record<string, string>
  ): Promise<void> {
    try {
      logger.info(`Connecting to MCP server: ${name} (stdio)`);
      logger.debug(`Command: ${command}`);
      logger.debug(`Args: ${JSON.stringify(args)}`);
      logger.debug(`Args length: ${args.length}, values: ${args.map((a, i) => `[${i}]="${a}"`).join(', ')}`);

      const transport = new StdioClientTransport({
        command,
        args,
        cwd: mcpServerCwd(args),
        // Merge process.env so spawned MCP servers inherit PATH and system vars.
        // Passing `env || {}` would strip PATH entirely, causing npx/uvx to fail.
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>, ...(env || {}) },
        // Pipe stderr so MCP server output (tracebacks, warnings) never reaches
        // the user's terminal.  We drain the pipe immediately to prevent buildup.
        stderr: 'pipe',
      });
      // Drain the stderr pipe — data events are consumed and discarded so the
      // stream never blocks and memory doesn't accumulate.
      (transport.stderr as import('stream').Readable | null)?.resume();

      await this.connectWithTransport(name, transport);
      this.connections.get(name)!.takesWorkspace = takesWorkspace(args);
    } catch (error) {
      throw new MCPError(
        `Failed to connect to MCP server '${name}': ${error instanceof Error ? error.message : String(error)}`,
        name
      );
    }
  }

  /**
   * Connect to an HTTP/SSE-based MCP server
   */
  async connectSSE(
    name: string,
    url: string,
    headers?: Record<string, string>
  ): Promise<void> {
    try {
      logger.info(`Connecting to MCP server: ${name} (HTTP/SSE)`);
      logger.debug(`URL: ${url}`);

      const transport = new SSEClientTransport(
        new URL(url),
        headers ? {
          requestInit: {
            headers: headers,
          },
        } : undefined
      );

      await this.connectWithTransport(name, transport);
    } catch (error) {
      throw new MCPError(
        `Failed to connect to MCP server '${name}': ${error instanceof Error ? error.message : String(error)}`,
        name
      );
    }
  }

  /**
   * Common connection logic for any transport type
   */
  private async connectWithTransport(
    name: string,
    transport: StdioClientTransport | SSEClientTransport
  ): Promise<void> {
    const client = new Client(
      {
        name: 'jiva-agent',
        version: '0.3.0',
      },
      {
        capabilities: {},
      }
    );

    await client.connect(transport);

    // List available tools
    const toolsResult = await client.listTools();
    const tools = this.convertMCPTools(toolsResult.tools || []);

    this.connections.set(name, {
      name,
      client,
      transport,
      tools,
    });

    logger.success(`Connected to MCP server: ${name} (${tools.length} tools available)`);
  }

  /**
   * Disconnect from an MCP server
   */
  async disconnect(name: string): Promise<void> {
    const connection = this.connections.get(name);
    if (!connection) {
      logger.warn(`MCP server '${name}' not connected`);
      return;
    }

    try {
      await connection.client.close();
      this.connections.delete(name);
      logger.info(`Disconnected from MCP server: ${name}`);
    } catch (error) {
      logger.error(`Error disconnecting from MCP server '${name}'`, error);
    }
  }

  /**
   * Disconnect from all MCP servers
   */
  async disconnectAll(): Promise<void> {
    const names = Array.from(this.connections.keys());
    await Promise.all(names.map(name => this.disconnect(name)));
  }

  private readOnly = false;

  /**
   * Offer and run only the tools their server marks read-only
   * (`annotations.readOnlyHint`). A tool with no annotation counts as writing.
   */
  setReadOnly(readOnly: boolean): void {
    this.readOnly = readOnly;
  }

  private approver?: Approver;

  /** Ask before running any tool its server does not mark read-only. */
  setApprover(approver: Approver | undefined): void {
    this.approver = approver;
  }

  private denied?: readonly string[];

  /** Neither offer nor run tools matching these permission rules. */
  setDenied(rules: readonly string[] | undefined): void {
    this.denied = rules;
  }

  private offeredTools(connection: { name: string; tools: Tool[] }): Tool[] {
    return connection.tools.filter(t =>
      (!this.readOnly || t.annotations?.readOnlyHint === true)
      && !matchesRule(this.denied, `${connection.name}__${t.name}`));
  }

  /**
   * Get all available tools from all connected servers
   */
  getAllTools(): Tool[] {
    const allTools: Tool[] = [];

    for (const connection of this.connections.values()) {
      // Prefix tool names with server name to avoid conflicts
      const prefixedTools = this.offeredTools(connection).map(tool => ({
        ...tool,
        name: `${connection.name}__${tool.name}`,
        description: `[${connection.name}] ${tool.description}`,
      }));
      allTools.push(...prefixedTools);
    }

    return allTools;
  }

  /**
   * Get tools from a specific server
   */
  getServerTools(serverName: string): Tool[] {
    const connection = this.connections.get(serverName);
    if (!connection) {
      return [];
    }

    return this.offeredTools(connection).map(tool => ({
      ...tool,
      name: `${serverName}__${tool.name}`,
      description: `[${serverName}] ${tool.description}`,
    }));
  }

  /**
   * Execute a tool call
   */
  async executeTool(
    toolName: string,
    args: Record<string, any>,
    options: { signal?: AbortSignal } = {},
  ): Promise<any> {
    // Parse server name and actual tool name
    const [serverName, ...toolParts] = toolName.split('__');

    // Shell-type MCP tools (e.g. mcp-shell-server__shell_exec) get the same
    // self-kill guard as code mode's bash tool. Covers the Worker, its repair
    // path, code-mode MCP adapters, the evaluator and ClientAgent.
    if (isShellToolName(toolName)) {
      const guard = checkShellCommand(args?.command ?? args?.cmd);
      if (guard.blocked) {
        throw new MCPError(`${guard.reason} ${guard.suggestion}`, serverName);
      }
    }
    const actualToolName = toolParts.join('__');

    const connection = this.connections.get(serverName);
    if (!connection) {
      throw new MCPError(`MCP server '${serverName}' not connected`, serverName);
    }

    if (matchesRule(this.denied, toolName)) {
      throw new ToolDeclinedError(deniedMessage(toolName), serverName);
    }

    if (this.readOnly && !this.offeredTools(connection).some(t => t.name === actualToolName)) {
      throw new MCPError(`'${toolName}' is not available: this session is read-only`, serverName);
    }

    const changes = connection.tools.find(t => t.name === actualToolName)?.annotations?.readOnlyHint !== true;
    if (this.approver && changes && !(await this.approver({ tool: toolName, args }, options.signal))) {
      throw new ToolDeclinedError(declinedMessage(toolName), serverName);
    }

    // Aborting rejects the call at once and sends the server a cancellation
    // notification (per request: the SDK never removes its abort listener).
    const signal = options.signal ?? currentAbortSignal();
    throwIfAborted(signal);
    const request = linkedController(signal);

    try {
      logger.debug(`Executing tool: ${toolName}`, args);

      const result = await connection.client.callTool(
        {
          name: actualToolName,
          arguments:
            this.workspace && connection.takesWorkspace && actualToolName === 'shell_exec'
              ? shellCallArgs(args, this.workspace)
              : args,
        },
        undefined,
        { signal: request.signal },
      );

      logger.debug(`Tool result from ${toolName}:`, result);

      // Extract content from MCP response (both text and images)
      if (result.content && Array.isArray(result.content)) {
        const textContent = result.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text)
          .join('\n');

        const imageContent = result.content
          .filter((c: any) => c.type === 'image')
          .map((c: any) => ({
            base64: c.data,
            mimeType: c.mimeType || 'image/png'
          }));

        // Return both text and images if images present
        if (imageContent.length > 0) {
          logger.debug(`  Tool returned ${imageContent.length} image(s)`);
          return {
            text: textContent,
            images: imageContent
          };
        }

        return textContent || result;
      }

      return result;
    } catch (error) {
      if (signal?.aborted) throw new AbortedError();
      throw new MCPError(
        `Failed to execute tool '${toolName}': ${error instanceof Error ? error.message : String(error)}`,
        serverName
      );
    } finally {
      request.dispose();
    }
  }

  /**
   * Convert MCP tool definitions to our internal Tool format
   */
  private convertMCPTools(mcpTools: any[]): Tool[] {
    return mcpTools.map(tool => ({
      name: tool.name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema || {
        type: 'object',
        properties: {},
      },
      // Keep annotations (readOnlyHint etc.) so the tool scheduler can run
      // read-only MCP tools in parallel. Never sent to the model.
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    }));
  }

  /**
   * Check if a server is connected
   */
  isConnected(serverName: string): boolean {
    return this.connections.has(serverName);
  }

  /**
   * Get list of connected server names
   */
  getConnectedServers(): string[] {
    return Array.from(this.connections.keys());
  }

  /**
   * Refresh tools from a specific server
   */
  async refreshTools(serverName: string): Promise<void> {
    const connection = this.connections.get(serverName);
    if (!connection) {
      throw new MCPError(`MCP server '${serverName}' not connected`, serverName);
    }

    try {
      const toolsResult = await connection.client.listTools();
      connection.tools = this.convertMCPTools(toolsResult.tools || []);
      logger.info(`Refreshed tools for MCP server: ${serverName} (${connection.tools.length} tools)`);
    } catch (error) {
      throw new MCPError(
        `Failed to refresh tools for '${serverName}': ${error instanceof Error ? error.message : String(error)}`,
        serverName
      );
    }
  }
}
