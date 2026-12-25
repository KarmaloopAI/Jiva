/**
 * Chat routes - REST API with Server-Sent Events (SSE) streaming
 */

import { Express, Request, Response } from 'express';
import { SessionManager } from '../session-manager.js';
import { validateAgentConfig } from '../agent-config.js';
import { logger } from '../../../utils/logger.js';
import { isSafeId } from '../middleware/auth.js';
import { getDefaultFilesystemAllowedPath, FILESYSTEM_MCP_PACKAGE } from '../../../utils/platform.js';

export function setupChatRoutes(app: Express, sessionManager: SessionManager): void {
  /**
   * Send a message (non-streaming)
   * POST /api/chat
   *
   * Optional body field `agentConfig` supplies per-session overrides for the
   * "create-on-chat" shortcut path (session is created on first chat if it
   * doesn't exist). It is validated before session creation.
   */
  app.post('/api/chat', async (req: Request, res: Response) => {
    try {
      const { tenantId, sessionId } = req.auth!;
      const { message } = req.body;

      if (!message || typeof message !== 'string') {
        res.status(400).json({ error: 'Message is required and must be a string' });
        return;
      }

      // Validate per-session agentConfig (if supplied) before creating a session.
      const agentConfig = req.body?.agentConfig;
      const validation = validateAgentConfig(agentConfig);
      if (!validation.valid) {
        res.status(400).json({
          error: 'Invalid agentConfig',
          details: validation.errors,
        });
        return;
      }

      // Get or create session
      const agent = await sessionManager.getOrCreateSession(tenantId, sessionId, agentConfig);

      // Process message
      const response = await agent.chat(message);

      // Update activity
      sessionManager.updateActivity(tenantId, sessionId);

      res.status(200).json({
        success: true,
        response: response.content,
        iterations: response.iterations,
        toolsUsed: response.toolsUsed,
        // toolCalls is undefined for CodeAgent (code-mode) sessions → omitted
        // from JSON. Only the Chat-mode (DualAgent) path threads args through.
        ...(response.toolCalls !== undefined && { toolCalls: response.toolCalls }),
        ...(response.plan !== undefined && { plan: response.plan }),
        ...(response.tokenUsage && { tokenUsage: response.tokenUsage }),
      });
    } catch (error) {
      logger.error('[API] Chat error:', error);
      res.status(500).json({ 
        error: 'Failed to process message',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  /**
   * Send a message with streaming (Server-Sent Events)
   * POST /api/chat/stream
   *
   * Optional body field `agentConfig` supplies per-session overrides for the
   * "create-on-chat" shortcut path. It is validated BEFORE the SSE headers are
   * sent, so a bad config returns a normal JSON 400 instead of an error
   * mid-stream.
   */
  app.post('/api/chat/stream', async (req: Request, res: Response) => {
    try {
      const { tenantId, sessionId } = req.auth!;
      const { message } = req.body;

      if (!message || typeof message !== 'string') {
        res.status(400).json({ error: 'Message is required and must be a string' });
        return;
      }

      // Validate per-session agentConfig BEFORE sending SSE headers, so an
      // invalid config returns a normal JSON 400 rather than an error event
      // mid-stream (which clients can't easily surface as a creation failure).
      const agentConfig = req.body?.agentConfig;
      const validation = validateAgentConfig(agentConfig);
      if (!validation.valid) {
        res.status(400).json({
          error: 'Invalid agentConfig',
          details: validation.errors,
        });
        return;
      }

      // Setup SSE
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      // Helper to send SSE message
      const sendEvent = (event: string, data: any) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      try {
        // Get or create session
        const agent = await sessionManager.getOrCreateSession(tenantId, sessionId, agentConfig);

        sendEvent('status', { message: 'Processing request...' });

        // Process message (for now, not truly streaming from agent)
        // TODO: Implement streaming support in DualAgent
        const response = await agent.chat(message);

        // Send response
        sendEvent('response', {
          content: response.content,
          iterations: response.iterations,
          toolsUsed: response.toolsUsed,
          // toolCalls is undefined for CodeAgent (code-mode) sessions → omitted
          // from JSON. Only the Chat-mode (DualAgent) path threads args through.
          ...(response.toolCalls !== undefined && { toolCalls: response.toolCalls }),
          ...(response.plan !== undefined && { plan: response.plan }),
          ...(response.tokenUsage && { tokenUsage: response.tokenUsage }),
        });

        // Update activity
        sessionManager.updateActivity(tenantId, sessionId);

        sendEvent('done', { success: true });
        res.end();

      } catch (error) {
        logger.error('[API] Chat stream error:', error);
        sendEvent('error', { 
          message: error instanceof Error ? error.message : 'Unknown error'
        });
        res.end();
      }

    } catch (error) {
      logger.error('[API] Chat stream setup error:', error);
      res.status(500).json({ 
        error: 'Failed to setup stream',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  /**
   * Stop an ongoing agent turn (cancels the in-flight model call and tools)
   * POST /api/chat/stop
   */
  app.post('/api/chat/stop', async (req: Request, res: Response) => {
    try {
      const { tenantId, sessionId } = req.auth!;
      const agent = sessionManager.getActiveAgent(tenantId, sessionId);
      if (!agent) {
        res.status(404).json({ error: 'No active session found' });
        return;
      }
      agent.stop();
      res.status(200).json({ success: true, message: 'Stop signal sent' });
    } catch (error) {
      logger.error('[API] Failed to stop agent:', error);
      res.status(500).json({ error: 'Failed to send stop signal', message: error instanceof Error ? error.message : 'Unknown error' });
    }
  });

  /**
   * Get conversation history
   * GET /api/chat/history
   */
  app.get('/api/chat/history', async (req: Request, res: Response) => {
    try {
      const { tenantId, sessionId } = req.auth!;

      // Get session
      const agent = await sessionManager.getOrCreateSession(tenantId, sessionId);
      const history = agent.getConversationHistory();

      res.status(200).json({
        success: true,
        history,
        count: history.length,
      });
    } catch (error) {
      logger.error('[API] Failed to get history:', error);
      res.status(500).json({ 
        error: 'Failed to get history',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  /**
   * Run a message through the Evaluator Harness.
   * The main agent processes the request, then the evaluator validates completion
   * and nudges the main agent if gaps are found.
   *
   * POST /api/chat/harness
   * Body: { message: string, harness: "evaluator", conversationId?: string }
   */
  app.post('/api/chat/harness', async (req: Request, res: Response) => {
    try {
      const { tenantId, sessionId } = req.auth!;
      const { message, conversationId } = req.body;

      if (!message || typeof message !== 'string') {
        res.status(400).json({ error: 'message is required and must be a string' });
        return;
      }

      if (conversationId && !isSafeId(conversationId)) {
        res.status(400).json({ error: 'Invalid conversationId' });
        return;
      }

      // Get the main agent session (creates one if needed)
      const mainAgent = await sessionManager.getOrCreateSession(tenantId, sessionId);
      sessionManager.updateActivity(tenantId, sessionId);

      // Build evaluator harness from environment variables
      // (same model config as the main agent uses in session-manager.ts)
      const { createEvaluatorHarness } = await import('../../../evaluator/index.js');

      const evalEndpoint = process.env.JIVA_MODEL_BASE_URL || 'https://cloud.olakrutrim.com/v1/chat/completions';
      const evalApiKey = process.env.JIVA_MODEL_API_KEY || '';
      const evalModel = process.env.JIVA_MODEL_NAME || 'gpt-oss-120b';

      const tcEndpoint = process.env.JIVA_TOOL_CALLING_MODEL_BASE_URL;
      const tcApiKey = process.env.JIVA_TOOL_CALLING_MODEL_API_KEY;
      const tcModel = process.env.JIVA_TOOL_CALLING_MODEL_NAME;

      const orchestratorCfg = {
        endpoint: evalEndpoint,
        apiKey: evalApiKey,
        model: evalModel,
        useHarmonyFormat: false,
        ...(tcEndpoint && tcApiKey && tcModel && {
          toolCallingEndpoint: tcEndpoint,
          toolCallingApiKey: tcApiKey,
          toolCallingModel: tcModel,
        }),
      };

      // MCP servers for evaluator — filesystem access to validate produced files
      const envAllowedPaths = process.env.MCP_FILESYSTEM_ALLOWED_PATHS;
      const defaultAllowedPath = getDefaultFilesystemAllowedPath();
      const allowedPaths = envAllowedPaths
        ? envAllowedPaths.split(',').map((p) => p.trim()).filter(Boolean)
        : [defaultAllowedPath];

      const evalMcpServers: Record<string, any> = {
        filesystem: {
          command: 'npx',
          args: ['-y', FILESYSTEM_MCP_PACKAGE, ...allowedPaths],
          enabled: true,
        },
      };

      const harness = await createEvaluatorHarness(mainAgent, evalMcpServers, orchestratorCfg, {
        verbose: false,
      });

      const result = await harness.run(message, { targetConversationId: conversationId });

      // Cleanup evaluator MCP servers (main agent cleanup is handled by session manager)
      await harness['evaluatorAgent']['mcpManager'].cleanup();

      res.status(200).json({
        success: true,
        mainAgentResponse: result.mainAgentResponse,
        mainAgentIterations: result.mainAgentIterations,
        evaluation: result.evaluation,
        mainAgentTokenUsage: result.mainAgentTokenUsage,
        evaluatorTokenUsage: result.evaluatorTokenUsage,
      });
    } catch (error) {
      logger.error('[API] Harness error:', error);
      res.status(500).json({
        error: 'Failed to process harness request',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  /**
   * Clear conversation history
   * DELETE /api/chat/history
   */
  app.delete('/api/chat/history', async (req: Request, res: Response) => {
    try {
      const { tenantId, sessionId } = req.auth!;

      // Destroy and recreate session to clear history
      await sessionManager.destroySession(tenantId, sessionId);

      res.status(200).json({
        success: true,
        message: 'Conversation history cleared',
      });
    } catch (error) {
      logger.error('[API] Failed to clear history:', error);
      res.status(500).json({ 
        error: 'Failed to clear history',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });
}
