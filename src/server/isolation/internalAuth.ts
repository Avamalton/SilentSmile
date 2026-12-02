import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';

// Process-scoped fallback secret generated securely when INTERNAL_SERVICE_SECRET is not provided.
// In single-ECS multi-container deployment, set INTERNAL_SERVICE_SECRET identically across all containers.
let ephemeralRuntimeSecret: string | null = null;

export function getInternalServiceSecret(): string {
  if (process.env.INTERNAL_SERVICE_SECRET && process.env.INTERNAL_SERVICE_SECRET.trim().length >= 16) {
    return process.env.INTERNAL_SERVICE_SECRET.trim();
  }
  if (!ephemeralRuntimeSecret) {
    ephemeralRuntimeSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralRuntimeSecret;
}

export function canonicalInternalBodyString(bodyPayload: unknown): string {
  if (bodyPayload === undefined || bodyPayload === null) return '';
  if (typeof bodyPayload === 'string') return bodyPayload === '{}' ? '' : bodyPayload;
  if (typeof bodyPayload === 'object' && !Array.isArray(bodyPayload) && Object.keys(bodyPayload as Record<string, unknown>).length === 0) {
    return '';
  }
  return JSON.stringify(bodyPayload);
}

export function buildInternalAuthHeaders(
  serviceRole: string,
  method: string,
  urlPath: string,
  bodyPayload?: unknown
): Record<string, string> {
  const secret = getInternalServiceSecret();
  const timestamp = String(Date.now());
  const bodyStr = method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD'
    ? ''
    : canonicalInternalBodyString(bodyPayload);
  const bodyHash = crypto.createHash('sha256').update(bodyStr).digest('hex');
  const signingString = `${serviceRole}:${timestamp}:${method.toUpperCase()}:${urlPath}:${bodyHash}`;
  const signature = crypto.createHmac('sha256', secret).update(signingString).digest('hex');

  return {
    'x-internal-service-role': serviceRole,
    'x-internal-timestamp': timestamp,
    'x-internal-signature': signature,
  };
}

export function verifyInternalSignature(params: {
  role: string;
  timestamp: string;
  method: string;
  urlPath: string;
  bodyStr: string;
  signature: string;
  maxSkewMs?: number;
}): boolean {
  const maxSkewMs = params.maxSkewMs ?? 60_000;
  const tsNum = Number(params.timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > maxSkewMs) {
    return false;
  }
  const secret = getInternalServiceSecret();
  const bodyHash = crypto.createHash('sha256').update(params.bodyStr).digest('hex');
  const signingString = `${params.role}:${params.timestamp}:${params.method.toUpperCase()}:${params.urlPath}:${bodyHash}`;
  const expected = crypto.createHmac('sha256', secret).update(signingString).digest('hex');

  const sigBuf = Buffer.from(params.signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

/**
 * Express middleware protecting all /internal/* RPC endpoints from unauthorized public/external access.
 */
export function requireInternalAuth(req: Request, res: Response, next: NextFunction): void {
  const role = String(req.headers['x-internal-service-role'] || '');
  const timestamp = String(req.headers['x-internal-timestamp'] || '');
  const signature = String(req.headers['x-internal-signature'] || '');

  if (!role || !timestamp || !signature) {
    res.status(401).json({ success: false, error: 'Unauthorized: Missing internal service credentials' });
    return;
  }

  const bodyStr =
    req.method === 'GET' || req.method === 'HEAD'
      ? ''
      : canonicalInternalBodyString(req.body);

  const ok = verifyInternalSignature({
    role,
    timestamp,
    method: req.method,
    urlPath: req.originalUrl || req.url,
    bodyStr,
    signature,
  });

  if (!ok) {
    res.status(403).json({ success: false, error: 'Forbidden: Invalid internal service HMAC signature' });
    return;
  }

  next();
}
