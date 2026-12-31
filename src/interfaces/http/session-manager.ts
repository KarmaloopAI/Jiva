/**
 * Session Manager - Lifecycle management for agent sessions
 *
 * Responsibilities:
 * - Create/destroy agent instances per session
 * - Track active sessions and enforce limits
 * - Handle idle timeouts
 * - Per-session MCP server initialization
 * - State persistence on shutdown
 *
 * When JIVA_CODE_MODE=true, sessions use CodeAgent (single-loop, in-process tools, LSP).
 * Otherwise the default DualAgent (Manager→Worker→Client) is used.
 */

import { EventEmitter } from 'events';
import { DualAgent } from '../../core/dual-agent.js';
import { ModelOrchestrator } from '../../models/orchestrator.js';
import { MCPServerManager } from '../../mcp/server-manager.js';
import { WorkspaceManager } from '../../core/workspace.js';
import { ConversationManager } from '../../core/conversation-manager.js';
import { StorageProvider } from '../../storage/provider.js';
import { LocalStorageProvider } from '../../storage/local-provider.js';
import { logger } from '../../utils/logger.js';
import { OrchestrationLogger } from '../../utils/orchestration-logger.js';
import { createModelClient } from '../../models/model-client.js';
import { modelClientConfigFromStored } from '../../models/client-config.js';
import { parseSlugList, OPENROUTER_ENDPOINT, type OpenRouterConfig } from '../../models/openrouter.js';
import { SARVAM_ENDPOINT, isSarvamEndpoint } from '../../models/sarvam.js';
import { resolveToolExecutionSettings } from '../../core/tool-scheduler.js';
import { Message } from '../../models/base.js';
import { PersonaManager } from '../../personas/persona-manager.js';
import { getDefaultFilesystemAllowedPath, FILESYSTEM_MCP_PACKAGE } from '../../utils/platform.js';
import type { IAgent } from '../../core/agent-interface.js';
import type { AgentConfig } from './agent-config.js';

export interface SessionConfig {
  storageProvider: StorageProvider;
  maxConcurrentSessions: number;
  idleTimeoutMs: number;
}

export interface SessionInfo {
  sessionId: string;
  tenantId: string;
  createdAt: Date;
  lastActivityAt: Date;
  messageCount: number;
  status: 'initializing' | 'active' | 'idle' | 'closing';
}

interface ActiveSession {
  agent: IAgent;
  mcpManager: MCPServerManager;
  workspace: WorkspaceManager;
  conversationManager: ConversationManager;
  personaManager: PersonaManager;
  /** Session-scoped storage provider — has a fixed (tenantId, sessionId) context
   *  and does NOT share mutable state with other sessions. */
  storageProvider: StorageProvider;
  /** Per-session orchestration logger — never shared across tenants. */
  orchestrationLogger: OrchestrationLogger;
  info: SessionInfo;
  idleTimer?: NodeJS.Timeout;
}

/** Parse a boolean env var ("true"/"false"/"1"/"0"); undefined when unset or unrecognised. */
function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(v)) return true;
  if (['false', '0', 'no'].includes(v)) return false;
  return undefined;
}

export class SessionManager extends EventEmitter {
  private sessions: Map<string, ActiveSession> = new Map();
  /** Deduplicates concurrent creation requests for the same session key. */
  private pendingSessions: Map<string, Promise<ActiveSession>> = new Map();
  private config: SessionConfig;

  constructor(config: SessionConfig) {
    super();
    this.config = config;
    logger.info(`[SessionManager] Initialized (max: ${config.maxConcurrentSessions}, timeout: ${config.idleTimeoutMs}ms)`);
  }

  /**
   * Get or create a session.
   *
   * Concurrent calls for the same (tenantId, sessionId) are deduplicated:
   * the second caller awaits the same creation Promise so only one session
   * object (and its MCP sub-processes) is ever created per key.
   *
   * When `agentConfig` is supplied, its values override the server-level
   * environment-variable defaults (model, tool-calling model, MCP servers,
   * code-mode LSP, max iterations, workspace dir) for this session only.
   * Per-session config is never persisted. If `agentConfig` is supplied for
   * an already-cached or already-pending session, it is logged and ignored
   * (the existing session's config wins).
   */
  async getOrCreateSession(tenantId: string, sessionId: string, agentConfig?: AgentConfig): Promise<IAgent> {
    const key = this.getSessionKey(tenantId, sessionId);

    // Fast path — session already active
    if (this.sessions.has(key)) {
      if (agentConfig) {
        logger.warn(
          `[SessionManager] agentConfig supplied for already-active session ${key} — ignored (existing session config retained)`,
        );
      }
      const session = this.sessions.get(key)!;
      this.resetIdleTimer(key);
      session.info.lastActivityAt = new Date();
      session.info.status = 'active';
      logger.debug(`[SessionManager] Reusing session: ${key}`);
      return session.agent;
    }

    // Deduplication — a concurrent request is already creating this session
    if (this.pendingSessions.has(key)) {
      if (agentConfig) {
        logger.warn(
          `[SessionManager] agentConfig supplied for pending session ${key} — ignored (existing session config retained)`,
        );
      }
      logger.debug(`[SessionManager] Awaiting pending session creation: ${key}`);
      const session = await this.pendingSessions.get(key)!;
      return session.agent;
    }

    // Check session limit
    if (this.sessions.size >= this.config.maxConcurrentSessions) {
      await this.cleanupIdleSessions();
      if (this.sessions.size >= this.config.maxConcurrentSessions) {
        throw new Error(`Maximum concurrent sessions reached (${this.config.maxConcurrentSessions})`);
      }
    }

    // Create new session; register the Promise before awaiting so concurrent
    // callers that arrive while we await find it in pendingSessions.
    logger.info(`[SessionManager] Creating session: ${key}`);
    const codeModeEnabled = agentConfig?.codeModeEnabled ?? process.env.JIVA_CODE_MODE === 'true';
    const creationPromise = this.createSession(tenantId, sessionId, codeModeEnabled, agentConfig);
    this.pendingSessions.set(key, creationPromise);

    try {
      const session = await creationPromise;
      this.sessions.set(key, session);
      this.resetIdleTimer(key);

      logger.setSessionId(sessionId);

      this.emit('sessionCreated', { tenantId, sessionId });
      return session.agent;
    } finally {
      // Always remove from pending, even on error
      this.pendingSessions.delete(key);
    }
  }

  /**
   * Create a new session with all components
   *
   * When `agentConfig` is supplied, its values replace the server-level
   * environment-variable reads for: the model name, tool-calling model name,
   * MCP server list, code-mode LSP flag, and max iterations. Per-session
   * config is NEVER persisted via storageProvider.setConfig() — it stays in
   * memory for the session's lifetime only (secrets never touch disk/GCS).
   */
  private async createSession(tenantId: string, sessionId: string, codeModeEnabled: boolean, agentConfig?: AgentConfig): Promise<ActiveSession> {
    const info: SessionInfo = {
      sessionId,
      tenantId,
      createdAt: new Date(),
      lastActivityAt: new Date(),
      messageCount: 0,
      status: 'initializing',
    };

    try {
      // Obtain a session-scoped storage provider.  This is a new, isolated
      // instance whose context (tenantId / sessionId) is fixed for the lifetime
      // of this session.  It shares the underlying GCS bucket connection and
      // per-tenant config cache with the singleton parent, but has its own
      // mutable state (logBuffer, context), so concurrent sessions from
      // different tenants never clobber each other's GCS paths.
      const storageProvider = this.config.storageProvider.createSessionScoped({ tenantId, sessionId });

      // Per-session orchestration logger.  Instantiated here (not via the
      // module-level singleton) so every session writes to its own buffer and
      // GCS path — concurrent tenants no longer cross-contaminate log output.
      const orchLogger = new OrchestrationLogger(storageProvider, sessionId);

      // Load or create config
      let modelConfig = await storageProvider.getConfig<{
        reasoning: {
          provider?: string;
          apiKey?: string;
          endpoint: string;
          model?: string;
          defaultModel?: string;
          useHarmonyFormat?: boolean;
          useGoogleADC?: boolean;
          reasoningEffortStrategy?: 'api_param' | 'system_prompt' | 'both';
          defaultMaxTokens?: number;
          headers?: Record<string, string>;
          openrouter?: OpenRouterConfig;
        };
        multimodal: null;
      }>('models');
      
      // Environment variables are SERVER-LEVEL DEFAULTS only.
      // Per-tenant GCS config takes full precedence — env vars are only applied
      // when no GCS config exists for this tenant (first-ever session).
      const envEndpoint = process.env.JIVA_MODEL_BASE_URL;
      const envApiKey = process.env.JIVA_MODEL_API_KEY;
      const envModel = process.env.JIVA_MODEL_NAME;

      if (!modelConfig) {
        // No per-tenant config yet — bootstrap from environment defaults
        const endpoint =
          envEndpoint ||
          (process.env.JIVA_MODEL_PROVIDER === 'openrouter' ? OPENROUTER_ENDPOINT : SARVAM_ENDPOINT);
        modelConfig = {
          reasoning: {
            provider: process.env.JIVA_MODEL_PROVIDER || 'sarvam',
            apiKey: envApiKey || '',
            endpoint,
            model: envModel || 'sarvam-105b',
            useHarmonyFormat: false,
            reasoningEffortStrategy: 'api_param' as const,
            // Sarvam models get their own output budget (models/sarvam.ts)
            ...(isSarvamEndpoint(endpoint) ? {} : { defaultMaxTokens: 4096 }),
            // OpenRouter routing from env (ignored for other endpoints)
            ...(process.env.JIVA_MODEL_PROVIDER_ORDER || process.env.JIVA_MODEL_ALLOW_FALLBACKS
              ? {
                  openrouter: {
                    providerOrder: parseSlugList(process.env.JIVA_MODEL_PROVIDER_ORDER),
                    allowFallbacks: parseBoolEnv(process.env.JIVA_MODEL_ALLOW_FALLBACKS),
                  },
                }
              : {}),
          },
          multimodal: null,
        };
        // Local storage is the CLI's own config.json: these defaults must not replace its models.
        if (!(storageProvider instanceof LocalStorageProvider)) {
          await storageProvider.setConfig('models', modelConfig);
        }
      }
      // Per-tenant GCS config exists → use it as-is; do NOT override with env vars.
      // To change a tenant's model, update their config.json in GCS directly.

      // Create model orchestrator
      const rm = modelConfig.reasoning as any;
      // agentConfig.model (when supplied) overrides the stored/env model name
      // for this session only — the endpoint/apiKey/strategy still come from the
      // tenant's stored config (secrets are never part of agentConfig).
      const reasoningModelName = agentConfig?.model ?? rm.model ?? rm.defaultModel;
      // Per-session OpenRouter overrides (agentConfig) layered over stored routing.
      const reasoningOpenRouter: OpenRouterConfig | undefined =
        agentConfig?.providerOrder !== undefined || agentConfig?.allowFallbacks !== undefined
          ? {
              ...(rm.openrouter ?? {}),
              ...(agentConfig?.providerOrder !== undefined
                ? { providerOrder: agentConfig.providerOrder }
                : {}),
              ...(agentConfig?.allowFallbacks !== undefined
                ? { allowFallbacks: agentConfig.allowFallbacks }
                : {}),
            }
          : rm.openrouter;
      const reasoningModel = createModelClient(
        modelClientConfigFromStored(rm, 'reasoning', {
          model: reasoningModelName,
          apiKey: rm.apiKey || '',
          useHarmonyFormat: rm.useHarmonyFormat ?? false,
          useGoogleADC: rm.useGoogleADC ?? false,
          hasVision: rm.hasVision ?? false,
          defaultReasoningEffort: 'high',
          openrouter: reasoningOpenRouter,
        }),
      );

      // Tool-calling model: when configured, serves as the PRIMARY model for tool-call
      // execution (reliable standard-JSON tool formatting). The reasoning model acts as
      // the secondary fallback.
      // Configure via JIVA_TOOL_CALLING_MODEL_BASE_URL / JIVA_TOOL_CALLING_MODEL_API_KEY /
      // JIVA_TOOL_CALLING_MODEL_NAME environment variables, OR via agentConfig.toolCallingModel
      // (which reuses the reasoning model's endpoint/apiKey for the session).
      const tcEndpoint = process.env.JIVA_TOOL_CALLING_MODEL_BASE_URL;
      const tcApiKey   = process.env.JIVA_TOOL_CALLING_MODEL_API_KEY;
      const tcModel    = agentConfig?.toolCallingModel ?? process.env.JIVA_TOOL_CALLING_MODEL_NAME;
      const toolCallingModel = (tcEndpoint && tcApiKey && tcModel)
        ? createModelClient({
            endpoint: tcEndpoint,
            apiKey: tcApiKey,
            model: tcModel,
            type: 'tool-calling',
            useHarmonyFormat: false, // standard OpenAI format for tool-calling LLMs
            // Patch 8: pass reasoning-effort config through as-is (undefined when
            // the catalog/config doesn't set it) instead of forcing 'medium'. A
            // plain tool-calling model (e.g. Groq llama-3.3-70b-versatile) rejects
            // `reasoning_effort` with a 400; an agent type whose tool-calling model
            // IS reasoning-capable can still opt in explicitly via its config.
            defaultReasoningEffort: undefined,
            reasoningEffortStrategy: undefined,
            // OpenRouter routing for the tool-calling model (env; ignored elsewhere)
            ...(process.env.JIVA_TOOL_CALLING_MODEL_PROVIDER_ORDER ||
            process.env.JIVA_TOOL_CALLING_MODEL_ALLOW_FALLBACKS
              ? {
                  openrouter: {
                    providerOrder: parseSlugList(process.env.JIVA_TOOL_CALLING_MODEL_PROVIDER_ORDER),
                    allowFallbacks: parseBoolEnv(process.env.JIVA_TOOL_CALLING_MODEL_ALLOW_FALLBACKS),
                  },
                }
              : {}),
          })
        : undefined;

      const orchestrator = new ModelOrchestrator({
        reasoningModel,
        multimodalModel: undefined,
        toolCallingModel,
      });

      // Initialize MCP servers per-session
      const mcpManager = new MCPServerManager();

      // Resolve allowed filesystem paths from env var, falling back to platform default
      const envAllowedPaths = process.env.MCP_FILESYSTEM_ALLOWED_PATHS;
      const defaultAllowedPath = getDefaultFilesystemAllowedPath();
      const allowedPaths = envAllowedPaths
        ? envAllowedPaths.split(',').map(p => p.trim()).filter(Boolean)
        : [defaultAllowedPath];

      const mcpEnabled = process.env.ENABLE_MCP_SERVERS !== 'false';
      const filesystemEnabled = process.env.MCP_FILESYSTEM_ENABLED !== 'false';

      const baseMcpServers: Record<string, any> = {};

      // When agentConfig.mcpServers is supplied, it REPLACES the filesystem
      // default and any stored MCP config for this session — the caller fully
      // controls the session's MCP surface (an empty array means "no MCP
      // servers for this session"). Otherwise fall back to the env-var
      // filesystem default + stored per-tenant config (original behavior).
      if (agentConfig?.mcpServers) {
        for (const serverConfig of agentConfig.mcpServers) {
          baseMcpServers[serverConfig.name] = {
            ...(serverConfig.url ? { url: serverConfig.url } : {}),
            ...(serverConfig.command ? { command: serverConfig.command } : {}),
            ...(serverConfig.args ? { args: serverConfig.args } : {}),
            ...(serverConfig.env ? { env: serverConfig.env } : {}),
            enabled: true,
          };
        }
        logger.info(
          `[SessionManager] Using ${agentConfig.mcpServers.length} MCP server(s) from agentConfig`,
        );
      } else {
        if (mcpEnabled && filesystemEnabled) {
          baseMcpServers.filesystem = {
            command: 'npx',
            args: ['-y', FILESYSTEM_MCP_PACKAGE, ...allowedPaths],
            enabled: true,
          };
          logger.info(`[SessionManager] Filesystem MCP paths: ${allowedPaths.join(', ')}`);
        }

        // Load MCP server config from storage
        const mcpConfig = await storageProvider.getConfig<Array<{
          name: string;
          command: string;
          args?: string[];
          env?: Record<string, string>;
        }>>('mcpServers');
        if (mcpConfig && Array.isArray(mcpConfig)) {
          for (const serverConfig of mcpConfig) {
            // Add to base servers (will override filesystem if configured)
            baseMcpServers[serverConfig.name] = {
              command: serverConfig.command,
              args: serverConfig.args,
              env: serverConfig.env,
              enabled: true,
            };
          }
        }
      }

      // Initialize all MCP servers (base + configured). Code-mode sessions
      // never receive the MCP manager (CodeAgent uses in-process tools), so
      // skip the per-session `npx` server startups entirely there.
      if (!codeModeEnabled) {
        await mcpManager.initialize(baseMcpServers);
      }

      // Initialize workspace
      // When agentConfig.workspaceDir is supplied, build WorkspaceManager in
      // local/config mode (session-scoped directory) instead of the
      // storage-provider mode (which resolves to the process-wide process.cwd()
      // and is NOT session-scoped). The config-mode constructor overload
      // already exists upstream — it verifies the directory exists during
      // initialize() and throws WorkspaceError if not.
      const workspace = agentConfig?.workspaceDir
        ? new WorkspaceManager({ workspaceDir: agentConfig.workspaceDir })
        : new WorkspaceManager(storageProvider);
      await workspace.initialize();
      // Without one the storage-mode workspace is just the server's own folder.
      if (agentConfig?.workspaceDir) mcpManager.getClient().setWorkspace(workspace.getWorkspaceDir());

      // Initialize conversation manager with sessionId as default conversation ID
      // This ensures conversations are saved with the session ID, allowing them to be
      // loaded correctly when the session is restored
      const conversationManager = new ConversationManager(storageProvider, undefined, sessionId);

      // Initialize persona manager with per-tenant storage provider
      // This ensures persona config is isolated per tenant, not shared globally.
      // When a session-scoped workspaceDir is configured, also scan
      // `<workspaceDir>/skills` for standalone skills (patch 7).
      const additionalSkillsDirs = agentConfig?.workspaceDir
        ? [`${agentConfig.workspaceDir}/skills`]
        : [];
      const personaManager = new PersonaManager([], false, storageProvider, additionalSkillsDirs);
      await personaManager.initialize();

      // Merge persona MCP servers with session MCP servers
      // (chat mode only; added concurrently — they're independent processes)
      const personaMCPServers = personaManager.getPersonaMCPServers();
      if (!codeModeEnabled && Object.keys(personaMCPServers).length > 0) {
        logger.info(`[SessionManager] Adding ${Object.keys(personaMCPServers).length} MCP servers from active persona`);
        await Promise.allSettled(
          Object.entries(personaMCPServers).map(async ([name, config]) => {
            try {
              await mcpManager.addServer(name, config as any);
              logger.success(`[SessionManager] Added persona MCP server: ${name}`);
            } catch (error) {
              logger.warn(`[SessionManager] Failed to add persona MCP server '${name}': ${error instanceof Error ? error.message : String(error)}`);
            }
          }),
        );
      }

      // Load or create conversation
      const existingConversation = await storageProvider.loadConversation(sessionId);
      let conversationHistory: Message[] = [];
      
      if (existingConversation) {
        conversationHistory = existingConversation.messages;
        info.messageCount = conversationHistory.length;
        logger.info(`[SessionManager] Restored conversation: ${conversationHistory.length} messages`);
      }

      // Create agent — CodeAgent for code mode, DualAgent for general mode
      let agent: IAgent;
      // Per-session parallel tool execution override (env JIVA_PARALLEL_TOOLS /
      // JIVA_MAX_TOOL_CONCURRENCY are applied inside the agents).
      const sessionToolExecution =
        agentConfig?.parallelTools !== undefined
          ? { ...resolveToolExecutionSettings(), parallel: agentConfig.parallelTools, resolved: true }
          : undefined;

      if (codeModeEnabled) {
        const { CodeAgent } = await import('../../code/agent.js');
        // agentConfig.codeLsp overrides JIVA_CODE_LSP for this session only.
        const lspEnabled = agentConfig?.codeLsp ?? process.env.JIVA_CODE_LSP !== 'false';
        // Server-level override for models with a larger context window than the
        // 128K CodeAgent's DEFAULT_COMPACTION_THRESHOLD assumes. Mirrors the
        // `codeMode.compactionThreshold` jiva-config field the CLI reads, since
        // this interface sources its per-tenant config from `storageProvider`
        // rather than a local config.json.
        const envCompactionThreshold = process.env.JIVA_CODE_COMPACTION_THRESHOLD;
        // agentConfig.maxIterations overrides the hardcoded default for this session.
        const maxIterations = agentConfig?.maxIterations ?? 50;
        agent = new CodeAgent({
          orchestrator,
          workspace,
          conversationManager,
          maxIterations,
          lspEnabled,
          compactionThreshold: envCompactionThreshold ? Number(envCompactionThreshold) : undefined,
          toolExecution: sessionToolExecution,
        });
        logger.info('[SessionManager] Using CodeAgent (code mode)');
      } else {
        // agentConfig.maxIterations overrides the hardcoded default for this session.
        const maxIterations = agentConfig?.maxIterations ?? 20;
        agent = new DualAgent({
          orchestrator,
          mcpManager,
          workspace,
          conversationManager,
          personaManager,
          maxSubtasks: 20,
          maxIterations,
          autoSave: true,
          orchestrationLogger: orchLogger,
          // Chat-mode compaction (code mode reads JIVA_CODE_COMPACTION_THRESHOLD)
          ...(process.env.JIVA_COMPACTION_THRESHOLD ? { compactionThreshold: Number(process.env.JIVA_COMPACTION_THRESHOLD) } : {}),
          toolExecution: sessionToolExecution,
        });
      }

      info.status = 'active';

      return {
        agent,
        mcpManager,
        workspace,
        conversationManager,
        personaManager,
        storageProvider,
        orchestrationLogger: orchLogger,
        info,
      };

    } catch (error) {
      logger.error(`[SessionManager] Failed to create session ${sessionId}:`, error);
      throw error;
    }
  }

  /**
   * Destroy a session and persist state
   */
  async destroySession(tenantId: string, sessionId: string): Promise<void> {
    const key = this.getSessionKey(tenantId, sessionId);
    const session = this.sessions.get(key);

    if (!session) {
      logger.debug(`[SessionManager] Session not found: ${key}`);
      return;
    }

    logger.info(`[SessionManager] Destroying session: ${key}`);
    session.info.status = 'closing';

    // Clear idle timer
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
    }

    try {
      // Use the session's own scoped provider and logger so we write to the
      // right tenant path regardless of which tenant's context is currently
      // set on the shared singleton.
      const { storageProvider, orchestrationLogger: orchLogger } = session;

      // Persist conversation state
      const conversationHistory = session.agent.getConversationHistory();
      if (conversationHistory.length > 0) {
        // The agents' autoSave already accumulates per-turn token/cost totals
        // (and the title) on the stored conversation — keep that metadata and
        // only refresh messages. Lifetime counters are used only when nothing
        // was saved yet (overwriting them with this session's lifetime totals
        // would drop everything from before a restore).
        const existing = await storageProvider.loadConversation(sessionId).catch(() => null);
        const tokenUsage = session.agent.getTokenUsage();
        await storageProvider.saveConversation({
          metadata: {
            ...(existing?.metadata ?? {
              totalPromptTokens: tokenUsage.promptTokens,
              totalCompletionTokens: tokenUsage.completionTokens,
              totalTokens: tokenUsage.totalTokens,
              ...(tokenUsage.totalCostUsd ? { totalCostUsd: tokenUsage.totalCostUsd } : {}),
              ...(tokenUsage.totalCostInr ? { totalCostInr: tokenUsage.totalCostInr } : {}),
            }),
            id: sessionId,
            created: existing?.metadata?.created ?? session.info.createdAt.toISOString(),
            updated: new Date().toISOString(),
            messageCount: conversationHistory.length,
          },
          messages: conversationHistory,
        });
        logger.debug(`[SessionManager] Persisted ${conversationHistory.length} messages`);
      }

      // Flush orchestration logs for this session
      await orchLogger.flush();

      // Flush structured logs
      await storageProvider.flushLogs();

      // Clean up session-specific logger context
      logger.clearSessionContext(sessionId);

      // Cleanup agent (shuts down LSP servers in code mode)
      await session.agent.cleanup();

      // Cleanup MCP servers
      await session.mcpManager.cleanup();

    } catch (error) {
      logger.error(`[SessionManager] Error persisting session ${key}:`, error);
    }

    this.sessions.delete(key);
    this.emit('sessionDestroyed', { tenantId, sessionId });
    logger.info(`[SessionManager] Session destroyed: ${key}`);
  }

  /**
   * Get session info
   */
  getSessionInfo(tenantId: string, sessionId: string): SessionInfo | null {
    const key = this.getSessionKey(tenantId, sessionId);
    const session = this.sessions.get(key);
    return session ? { ...session.info } : null;
  }

  /**
   * List all active sessions for a tenant
   */
  listSessions(tenantId: string): SessionInfo[] {
    const sessions: SessionInfo[] = [];
    for (const [key, session] of this.sessions) {
      if (key.startsWith(`${tenantId}:`)) {
        sessions.push({ ...session.info });
      }
    }
    return sessions;
  }

  /**
   * Update activity timestamp (call on each message)
   */
  updateActivity(tenantId: string, sessionId: string): void {
    const key = this.getSessionKey(tenantId, sessionId);
    const session = this.sessions.get(key);
    
    if (session) {
      session.info.lastActivityAt = new Date();
      session.info.messageCount++;
      this.resetIdleTimer(key);
      
      // Ensure logger knows current session context
      logger.setSessionId(sessionId);
    }
  }

  /**
   * Reset idle timer for a session
   */
  private resetIdleTimer(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;

    // Clear existing timer
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
    }

    // Set new timer
    session.idleTimer = setTimeout(async () => {
      logger.info(`[SessionManager] Session idle timeout: ${key}`);
      const [tenantId, sessionId] = key.split(':');
      await this.destroySession(tenantId, sessionId);
    }, this.config.idleTimeoutMs);
  }

  /**
   * Cleanup idle sessions
   */
  private async cleanupIdleSessions(): Promise<void> {
    const now = Date.now();
    const toDestroy: Array<{ tenantId: string; sessionId: string }> = [];

    for (const [key, session] of this.sessions) {
      const idleMs = now - session.info.lastActivityAt.getTime();
      if (idleMs > this.config.idleTimeoutMs) {
        const [tenantId, sessionId] = key.split(':');
        toDestroy.push({ tenantId, sessionId });
      }
    }

    for (const { tenantId, sessionId } of toDestroy) {
      await this.destroySession(tenantId, sessionId);
    }

    if (toDestroy.length > 0) {
      logger.info(`[SessionManager] Cleaned up ${toDestroy.length} idle session(s)`);
    }
  }

  /**
   * Shutdown all sessions gracefully
   */
  async shutdown(): Promise<void> {
    logger.info(`[SessionManager] Shutting down ${this.sessions.size} session(s)...`);
    
    const shutdownPromises: Promise<void>[] = [];
    for (const [key] of this.sessions) {
      const [tenantId, sessionId] = key.split(':');
      shutdownPromises.push(this.destroySession(tenantId, sessionId));
    }

    await Promise.all(shutdownPromises);
    logger.info('[SessionManager] All sessions shut down');
  }

  /**
   * Get stats
   */
  getStats(): { total: number; byTenant: Record<string, number> } {
    const byTenant: Record<string, number> = {};
    
    for (const [key] of this.sessions) {
      const tenantId = key.split(':')[0];
      byTenant[tenantId] = (byTenant[tenantId] || 0) + 1;
    }

    return {
      total: this.sessions.size,
      byTenant,
    };
  }

  /**
   * Return the agent for an existing session without creating one.
   * Used by the stop endpoint to signal a running chat() call.
   * Returns null if the session does not exist.
   */
  getActiveAgent(tenantId: string, sessionId: string): IAgent | null {
    const key = this.getSessionKey(tenantId, sessionId);
    return this.sessions.get(key)?.agent ?? null;
  }

  /**
   * Get the live status string for a session.
   *
   * Reads `currentStatus` off the session's per-session OrchestrationLogger —
   * the latest event the agent emitted while processing a `POST /api/chat`
   * turn. Designed to be polled concurrently from a separate HTTP request
   * while a chat turn is in flight (Node's event loop services the poll while
   * `agent.chat()` awaits the model provider).
   *
   * Returns `null` if the session does not exist — an expected poll outcome
   * (e.g. polling before/after the session's lifetime), not an error.
   */
  getSessionStatus(tenantId: string, sessionId: string): string | null {
    const key = this.getSessionKey(tenantId, sessionId);
    const session = this.sessions.get(key);
    if (!session) return null;
    return session.orchestrationLogger.getCurrentStatus();
  }

  private getSessionKey(tenantId: string, sessionId: string): string {
    return `${tenantId}:${sessionId}`;
  }
}
