/**
 * JWT Bearer Token Authentication with JWKS verification (#419).
 *
 * Supports RS256 and EdDSA algorithms. Verifies JWT signature using a
 * JWKS endpoint, validates standard claims (iss, aud, exp, nbf, sub),
 * extracts scopes, and enforces least-privilege access.
 *
 * Tokens are cached in memory with TTL matching token expiration.
 */
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { verifyApiKey } from './auth.js';
import { annotateSpan } from './tracing.js';

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_JWKS_CACHE_ENTRIES = 10;

class JwksCache {
  constructor() {
    this.cache = new Map();
    this.timestamps = new Map();
  }

  get(jwksUri) {
    const now = Date.now();
    const ts = this.timestamps.get(jwksUri);
    if (ts && now - ts < JWKS_CACHE_TTL_MS) {
      return this.cache.get(jwksUri);
    }
    return null;
  }

  set(jwksUri, jwks) {
    if (this.cache.size >= MAX_JWKS_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
      this.timestamps.delete(oldest);
    }
    this.cache.set(jwksUri, jwks);
    this.timestamps.set(jwksUri, Date.now());
  }
}

const jwksCache = new JwksCache();
/** Map of jwksUri => in-flight Promise<JwksSet> */
const jwksInFlight = new Map();

function hasNonEmptyClaim(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) {
    return value.length > 0 && value.every(v => typeof v === 'string' && v.trim().length > 0);
  }
  return false;
}

/**
 * Thrown when a verified token lacks a scope the verifier requires. Callers
 * branch on the class; the message is for logs only (#911).
 */
export class MissingScopeError extends Error {
  constructor(missingScope, requiredScopes) {
    super(`missing_required_scope: ${missingScope}`);
    this.name = 'MissingScopeError';
    this.requiredScopes = [...requiredScopes];
  }
}

export function createJwtVerifier(jwksUri, options = {}) {
  const { issuer = null, audience = null, clockTolerance = 30, requiredScopes = [] } = options;

  if (!hasNonEmptyClaim(issuer)) {
    throw new Error('JWT verifier requires a non-empty issuer');
  }
  if (!hasNonEmptyClaim(audience)) {
    throw new Error('JWT verifier requires a non-empty audience');
  }

  async function verifyToken(token) {
    let jwks = jwksCache.get(jwksUri);
    if (!jwks) {
      // Single-flight: a burst that misses the TTL shares one construction
      // per JWKS URI instead of building one remote set per request (#679).
      let construction = jwksInFlight.get(jwksUri);
      if (!construction) {
        construction = (async () => {
          const jwksResult = createRemoteJWKSet(new URL(jwksUri), {
            cacheMaxAge: JWKS_CACHE_TTL_MS,
            cooldownDuration: JWKS_CACHE_TTL_MS,
          });
          jwksCache.set(jwksUri, jwksResult);
          return jwksResult;
        })();
        // Register before awaiting, so every concurrent caller sees this
        // attempt instead of starting its own.
        jwksInFlight.set(jwksUri, construction);

        // Settle-time cleanup: a rejection must not be cached, so a call after
        // a failed construction retries instead of awaiting a dead promise.
        construction
          .finally(() => {
            if (jwksInFlight.get(jwksUri) === construction) jwksInFlight.delete(jwksUri);
          })
          .catch(() => {});
      }

      // Use the resolver this attempt built: a second cache lookup could miss
      // it if other cold URIs evicted the entry before this continuation ran.
      jwks = await construction;
      if (!jwks) {
        throw new Error('JWKS fetch did not populate cache');
      }
    }

    const verifyOptions = {
      clockTolerance,
      issuer,
      audience,
    };

    const { payload } = await jwtVerify(token, jwks, verifyOptions);
    return payload;
  }

  async function verifyAndExtractScopes(token) {
    const payload = await verifyToken(token);
    const scopes = Array.isArray(payload.scp)
      ? payload.scp
      : Array.isArray(payload.scope)
        ? payload.scope.split(' ')
        : typeof payload.scope === 'string'
          ? payload.scope.split(' ')
          : [];

    for (const required of requiredScopes) {
      if (!scopes.includes(required)) {
        throw new MissingScopeError(required, requiredScopes);
      }
    }

    return { payload, scopes };
  }

  return { verifyToken, verifyAndExtractScopes };
}

export function createAuthMiddlewareWithJwt({ config, audit }) {
  const { apiKeys = [] } = config;

  const jwtConfig = config.jwt ?? {};
  let jwtVerifier = null;
  if (jwtConfig.jwksUri) {
    jwtVerifier = createJwtVerifier(jwtConfig.jwksUri, {
      issuer: jwtConfig.issuer ?? null,
      audience: jwtConfig.audience ?? null,
      clockTolerance: jwtConfig.clockTolerance ?? 30,
      requiredScopes: jwtConfig.requiredScopes ?? [],
    });
  }

  async function requireApiKey(req, reply) {
    if (apiKeys.length === 0 && !jwtVerifier) return;

    const authHeader = req.headers.authorization;
    if (!authHeader) {
      audit('auth_failure', { actor: `ip:${req.ip}`, reason: 'missing_auth_header' });
      reply.header?.('WWW-Authenticate', 'Bearer');
      return reply.code(401).send({
        isValid: false,
        invalidReason: 'missing_auth_header',
        invalidMessage: 'unauthorized',
        reason: 'missing_auth_header',
      });
    }

    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);

      if (jwtVerifier && token.includes('.')) {
        try {
          const { payload, scopes } = await jwtVerifier.verifyAndExtractScopes(token);

          const keyId = payload.sub ?? payload.azp ?? 'jwt';
          if (req.span) req.span.keyId = keyId;
          // A JWT subject is an opaque, case-sensitive identifier. Keep the
          // issuer's spelling so two subjects that differ only in case remain
          // distinct tenants in rate-limit buckets, usage and audit records
          // (#912). Only API-key ids, which are issued uppercase, are
          // normalised in the paths below.
          req.keyId = keyId;
          annotateSpan({ 'tenant.id': req.keyId });
          req.scopes = scopes;
          req.jwtPayload = payload;
          return;
        } catch (err) {
          console.error(
            `[Auth] JWT verification failed: ${err.code ?? err.name ?? 'Error'}: ${err.message}`,
          );
          let reason = 'invalid_token';
          if (err.code === 'ERR_JWT_EXPIRED') {
            reason = 'token_expired';
          } else if (err instanceof MissingScopeError) {
            reason = 'insufficient_scope';
          }

          const failure = {
            isValid: false,
            invalidReason: reason,
            invalidMessage: 'unauthorized',
            reason,
          };
          if (apiKeys.length > 0) {
            const keyResult = verifyApiKey(authHeader, apiKeys);
            if (keyResult.valid) {
              const keyId = keyResult.keyId;
              if (req.span) req.span.keyId = keyId;
              req.keyId = keyId.toUpperCase();
              annotateSpan({ 'tenant.id': req.keyId });
              return;
            }
            failure.invalidReason = keyResult.reason;
            failure.reason = keyResult.reason;
          }
          audit('auth_failure', { actor: `ip:${req.ip}`, reason: failure.reason });
          reply.header?.('WWW-Authenticate', 'Bearer');
          return reply.code(401).send(failure);
        }
      }

      const result = verifyApiKey(authHeader, apiKeys);
      if (!result.valid) {
        audit('auth_failure', { actor: `ip:${req.ip}`, reason: result.reason });
        reply.header?.('WWW-Authenticate', 'Bearer');
        return reply.code(401).send({
          isValid: false,
          invalidReason: result.reason,
          invalidMessage: 'unauthorized',
          reason: result.reason,
        });
      }

      if (req.span) req.span.keyId = result.keyId;
      req.keyId = result.keyId.toUpperCase();
      annotateSpan({ 'tenant.id': req.keyId });
      return;
    }

    const result = verifyApiKey(authHeader, apiKeys);
    if (!result.valid) {
      audit('auth_failure', { actor: `ip:${req.ip}`, reason: result.reason });
      reply.header?.('WWW-Authenticate', 'Bearer');
      return reply.code(401).send({
        isValid: false,
        invalidReason: result.reason,
        invalidMessage: 'unauthorized',
        reason: result.reason,
      });
    }

    if (req.span) req.span.keyId = result.keyId;
    req.keyId = result.keyId.toUpperCase();
    annotateSpan({ 'tenant.id': req.keyId });
  }

  async function requireApiKeyStrict(req, reply) {
    if (apiKeys.length === 0 && !jwtVerifier) {
      reply.header?.('WWW-Authenticate', 'Bearer');
      return reply.code(401).send({
        isValid: false,
        invalidReason: 'open_mode_usage_forbidden',
        invalidMessage: 'unauthorized',
      });
    }
    return requireApiKey(req, reply);
  }

  function requireScope(...scopes) {
    return async (req, reply) => {
      if (!req.scopes || !scopes.every(s => req.scopes.includes(s))) {
        audit('auth_failure', {
          actor: req.keyId ?? `ip:${req.ip}`,
          reason: 'insufficient_scope',
          required: scopes,
          granted: req.scopes ?? [],
        });
        reply.header?.('WWW-Authenticate', 'Bearer');
        return reply.code(403).send({
          isValid: false,
          invalidReason: 'insufficient_scope',
          invalidMessage: `Required scope(s): ${scopes.join(', ')}`,
          reason: 'insufficient_scope',
        });
      }
    };
  }

  return { requireApiKey, requireApiKeyStrict, requireScope };
}

export default { createJwtVerifier, createAuthMiddlewareWithJwt };
