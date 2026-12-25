/**
 * Authentication Middleware
 * 
 * Verifies JWT tokens and extracts tenantId/sessionId for storage context.
 * Supports multiple auth strategies:
 * - Firebase Auth
 * - Custom JWT (HS256/RS256)
 * - Development mode (no auth)
 */

import { randomUUID } from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { logger } from '../../../utils/logger.js';

export interface AuthContext {
  tenantId: string;
  sessionId: string;
  userId?: string;
  email?: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/** Tenant, session and conversation ids become file and bucket paths. */
export function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && id !== '' && id !== '.' && id !== '..' && !/[/\\\x00-\x1f]/.test(id);
}

function checkContext(context: AuthContext): AuthContext {
  const tenantId: unknown = typeof context.tenantId === 'number' ? String(context.tenantId) : context.tenantId;
  const sessionId: unknown = typeof context.sessionId === 'number' ? String(context.sessionId) : context.sessionId;
  if (!isSafeId(tenantId) || !isSafeId(sessionId)) {
    throw new Error('Invalid tenant or session id');
  }
  return { ...context, tenantId, sessionId };
}

/**
 * Extract and verify JWT token
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Development mode or auth disabled bypass
    if (process.env.AUTH_DISABLED === 'true') {
      logger.debug('[Auth] Auth disabled - bypassing authentication');
      req.auth = checkContext({
        tenantId: req.headers['x-tenant-id'] as string || 'dev-tenant',
        sessionId: req.headers['x-session-id'] as string || generateSessionId(),
        userId: 'dev-user',
        email: 'dev@jiva.local',
      });
      next();
      return;
    }

    // Extract token
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing or invalid authorization header' });
      return;
    }

    const token = authHeader.substring(7);

    // Verify token based on strategy
    const authStrategy = process.env.AUTH_STRATEGY || 'custom';
    let authContext: AuthContext;

    switch (authStrategy) {
      case 'firebase':
        authContext = await verifyFirebaseToken(token);
        break;
      case 'custom':
        authContext = await verifyCustomToken(token);
        break;
      default:
        throw new Error(`Unknown auth strategy: ${authStrategy}`);
    }

    // Attach to request
    req.auth = checkContext(authContext);
    next();

  } catch (error) {
    logger.error('[Auth] Authentication failed:', error);
    res.status(401).json({ 
      error: 'Authentication failed', 
      message: error instanceof Error ? error.message : 'Invalid token'
    });
  }
}

/**
 * Verify Firebase ID token
 */
async function verifyFirebaseToken(token: string): Promise<AuthContext> {
  let app: any;
  let auth: any;
  try {
    // Dynamic imports keep firebase-admin optional
    // @ts-expect-error - firebase-admin is an optional peer dependency
    app = await import('firebase-admin/app');
    // @ts-expect-error - firebase-admin is an optional peer dependency
    auth = await import('firebase-admin/auth');
  } catch {
    throw new Error('AUTH_STRATEGY=firebase needs the firebase-admin package installed');
  }

  if (!app.getApps().length) {
    // Without a service account, Application Default Credentials are used
    const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
    app.initializeApp(serviceAccount ? { credential: app.cert(JSON.parse(serviceAccount)) } : undefined);
  }

  const decodedToken = await auth.getAuth().verifyIdToken(token);

  return {
    tenantId: decodedToken.uid, // Use Firebase UID as tenantId
    sessionId: decodedToken.session_id || generateSessionId(),
    userId: decodedToken.uid,
    email: decodedToken.email,
  };
}

/**
 * Verify custom JWT token
 */
async function verifyCustomToken(token: string): Promise<AuthContext> {
  const secret = process.env.JWT_SECRET;

  if (!secret) {
    throw new Error('JWT_SECRET not configured');
  }

  const decoded = jwt.verify(token, secret) as any;

  if (!decoded.tenantId && !decoded.sub) {
    throw new Error('Token missing tenantId/sub claim');
  }

  return {
    tenantId: decoded.tenantId || decoded.sub,
    sessionId: decoded.sessionId || decoded.session_id || generateSessionId(),
    userId: decoded.userId || decoded.sub,
    email: decoded.email,
  };
}

/**
 * Generate a session ID
 */
function generateSessionId(): string {
  return `session-${randomUUID()}`;
}

/**
 * Optional: Extract auth from WebSocket connection
 */
export async function extractAuthFromWebSocket(request: any): Promise<AuthContext> {
  const url = new URL(request.url || '', `http://${request.headers.host}`);
  const token = url.searchParams.get('token') || request.headers.authorization?.replace('Bearer ', '');

  if (!token) {
    throw new Error('No token provided');
  }

  // Development mode
  if (process.env.NODE_ENV === 'development' && process.env.AUTH_DISABLED === 'true') {
    return checkContext({
      tenantId: url.searchParams.get('tenantId') || 'dev-tenant',
      sessionId: url.searchParams.get('sessionId') || generateSessionId(),
      userId: 'dev-user',
      email: 'dev@jiva.local',
    });
  }

  // Verify token
  const authStrategy = process.env.AUTH_STRATEGY || 'custom';
  
  switch (authStrategy) {
    case 'firebase':
      return checkContext(await verifyFirebaseToken(token));
    case 'custom':
      return checkContext(await verifyCustomToken(token));
    default:
      throw new Error(`Unknown auth strategy: ${authStrategy}`);
  }
}
