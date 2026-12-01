import { createHash, randomBytes } from 'node:crypto';

import type { DB } from './db.js';

export const SCOPES = ['catalog:read', 'orders:read', 'orders:write', 'reports:read'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Caller {
    keyId: number;
    name: string;
    scopes: Scope[];
    dailyQuota: number;
}

const PREFIX = 'mcpd_';

/**
 * Keys are 32 random bytes, so a plain SHA-256 is enough to store them:
 * there is nothing to brute-force the way there is with a password.
 */
export function hashKey(key: string): string {
    return createHash('sha256').update(key).digest('hex');
}

function parseScopes(raw: string): Scope[] {
    const scopes = raw
        .split(/[\s,]+/)
        .map(s => s.trim())
        .filter(Boolean);
    for (const scope of scopes) {
        if (!SCOPES.includes(scope as Scope)) {
            throw new Error(`Unknown scope "${scope}". Valid scopes: ${SCOPES.join(', ')}`);
        }
    }
    return scopes as Scope[];
}

/** Creates a key and returns the plain value. It is shown once and never stored. */
export function createKey(db: DB, opts: { name: string; scopes: string; dailyQuota: number }): { id: number; key: string } {
    const scopes = parseScopes(opts.scopes);
    if (scopes.length === 0) throw new Error('A key needs at least one scope');
    if (!Number.isInteger(opts.dailyQuota) || opts.dailyQuota < 0) throw new Error('dailyQuota must be a non-negative integer');
    const key = PREFIX + randomBytes(32).toString('base64url');
    const info = db
        .prepare('INSERT INTO api_keys (name, key_hash, scopes, daily_quota, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(opts.name, hashKey(key), scopes.join(' '), opts.dailyQuota, new Date().toISOString());
    return { id: Number(info.lastInsertRowid), key };
}

export function revokeKey(db: DB, name: string): boolean {
    const info = db
        .prepare('UPDATE api_keys SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL')
        .run(new Date().toISOString(), name);
    return info.changes === 1;
}

export function listKeys(db: DB) {
    return db.prepare('SELECT id, name, scopes, daily_quota, created_at, revoked_at FROM api_keys ORDER BY id').all() as {
        id: number;
        name: string;
        scopes: string;
        daily_quota: number;
        created_at: string;
        revoked_at: string | null;
    }[];
}

/** Returns the caller for a valid, unrevoked key, or undefined. */
export function findCaller(db: DB, key: string): Caller | undefined {
    if (!key.startsWith(PREFIX)) return undefined;
    const row = db
        .prepare('SELECT id, name, scopes, daily_quota FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
        .get(hashKey(key)) as { id: number; name: string; scopes: string; daily_quota: number } | undefined;
    if (!row) return undefined;
    return { keyId: row.id, name: row.name, scopes: parseScopes(row.scopes), dailyQuota: row.daily_quota };
}
