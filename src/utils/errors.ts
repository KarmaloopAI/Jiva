export class JivaError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
    this.name = 'JivaError';
  }
}

export class ConfigurationError extends JivaError {
  constructor(message: string) {
    super(message, 'CONFIG_ERROR');
    this.name = 'ConfigurationError';
  }
}

export class ModelError extends JivaError {
  constructor(
    message: string,
    public modelName?: string,
    /**
     * Milliseconds to wait before retrying, parsed from the API response's
     * standard `Retry-After` header (RFC 6585) when the error was a 429.
     * Preferred over parsing provider-specific wording out of the error
     * message body, which only some providers (e.g. Groq) include.
     */
    public retryAfterMs?: number,
    /** The socket or DNS error code when the request failed without an HTTP response. */
    public networkCode?: string,
  ) {
    super(message, 'MODEL_ERROR');
    this.name = 'ModelError';
  }
}

export class MCPError extends JivaError {
  constructor(message: string, public serverName?: string) {
    super(message, 'MCP_ERROR');
    this.name = 'MCPError';
  }
}

/** The user said no to a tool call (`--ask`). */
export class ToolDeclinedError extends MCPError {}

export class WorkspaceError extends JivaError {
  constructor(message: string) {
    super(message, 'WORKSPACE_ERROR');
    this.name = 'WorkspaceError';
  }
}

export class ToolCallError extends JivaError {
  constructor(message: string, public toolName?: string) {
    super(message, 'TOOL_CALL_ERROR');
    this.name = 'ToolCallError';
  }
}
