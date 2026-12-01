import type { AuthInfo } from '@modelcontextprotocol/server';
import { createMcpHandler, OAuthError, OAuthErrorCode, requireBearerAuth } from '@modelcontextprotocol/server';

import { writeAudit } from './audit.js';
import type { DB } from './db.js';
import type { Caller } from './keys.js';
import { findCaller } from './keys.js';
import type { Clock } from './limits.js';
import { Quota, RateLimiter } from './limits.js';
import { buildServer, SERVER_VERSION } from './server.js';

export interface AppOptions {
    db: DB;
    keyRequestsPerMinute: number;
    now?: Clock;
}

/** How long one verification of a key is valid. Keys are checked again on every request anyway. */
const AUTH_TTL_SECONDS = 300;

/**
 * The HTTP surface as one web-standard fetch function:
 * GET /healthz, and POST /mcp behind API key auth and a per-key rate limit.
 * Host/Origin checks and the per-IP limit run in front of it, in http.ts.
 */
export function createApp({ db, keyRequestsPerMinute, now = Date.now }: AppOptions) {
    const quota = new Quota(db, now);
    const limiter = new RateLimiter(keyRequestsPerMinute, now);

    const gate = requireBearerAuth({
        verifier: {
            async verifyAccessToken(token: string): Promise<AuthInfo> {
                const caller = findCaller(db, token);
                if (!caller) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown or revoked API key');
                return {
                    token,
                    clientId: caller.name,
                    scopes: caller.scopes,
                    expiresAt: Math.floor(Date.now() / 1000) + AUTH_TTL_SECONDS,
                    extra: { caller }
                };
            }
        }
    });

    const mcp = createMcpHandler(({ authInfo }) => {
        const caller = authInfo?.extra?.caller as Caller | undefined;
        if (!caller) throw new Error('MCP handler reached without an authenticated caller');
        return buildServer({ db, caller, quota });
    });

    return {
        async fetch(request: Request): Promise<Response> {
            const { pathname } = new URL(request.url);
            if (pathname === '/healthz' && request.method === 'GET') {
                db.prepare('SELECT 1').get();
                return Response.json({ ok: true, version: SERVER_VERSION });
            }
            if (pathname !== '/mcp') return new Response('Not found', { status: 404 });

            const auth = await gate(request);
            if (auth instanceof Response) {
                writeAudit(db, { event: 'auth_failed', outcome: 'denied', detail: `HTTP ${auth.status}` });
                return auth;
            }
            const caller = auth.extra!.caller as Caller;
            const wait = limiter.take(String(caller.keyId));
            if (wait > 0) {
                writeAudit(db, { keyId: caller.keyId, event: 'rate_limited', outcome: 'denied', detail: `retry after ${wait}s` });
                return Response.json(
                    { error: 'rate_limited', message: `Too many requests for this API key. Retry in ${wait}s.` },
                    { status: 429, headers: { 'Retry-After': String(wait) } }
                );
            }
            return mcp.fetch(request, { authInfo: auth });
        },
        close: () => mcp.close()
    };
}
