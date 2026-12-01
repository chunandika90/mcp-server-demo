import { describe, expect, it } from 'vitest';

import { createKey, findCaller, hashKey, listKeys, revokeKey } from '../../src/keys.js';
import { seededDb } from '../helpers.js';

describe('API keys', () => {
    it('stores only the hash and finds the caller by the plain key', () => {
        const db = seededDb();
        const { key } = createKey(db, { name: 'demo', scopes: 'catalog:read reports:read', dailyQuota: 50 });
        expect(key).toMatch(/^mcpd_[A-Za-z0-9_-]{43}$/);

        const stored = db.prepare('SELECT key_hash FROM api_keys WHERE name = ?').get('demo') as { key_hash: string };
        expect(stored.key_hash).toBe(hashKey(key));
        expect(JSON.stringify(db.prepare('SELECT * FROM api_keys').all())).not.toContain(key);

        expect(findCaller(db, key)).toEqual({ keyId: 1, name: 'demo', scopes: ['catalog:read', 'reports:read'], dailyQuota: 50 });
    });

    it('rejects unknown, malformed and revoked keys', () => {
        const db = seededDb();
        const { key } = createKey(db, { name: 'demo', scopes: 'catalog:read', dailyQuota: 50 });
        expect(findCaller(db, 'mcpd_nope')).toBeUndefined();
        expect(findCaller(db, key.replace('mcpd_', 'xxxx_'))).toBeUndefined();
        expect(revokeKey(db, 'demo')).toBe(true);
        expect(revokeKey(db, 'demo')).toBe(false);
        expect(findCaller(db, key)).toBeUndefined();
        expect(listKeys(db)[0]!.revoked_at).not.toBeNull();
    });

    it('validates scopes and quota', () => {
        const db = seededDb();
        expect(() => createKey(db, { name: 'a', scopes: 'admin', dailyQuota: 1 })).toThrow(/Unknown scope "admin"/);
        expect(() => createKey(db, { name: 'b', scopes: '', dailyQuota: 1 })).toThrow(/at least one scope/);
        expect(() => createKey(db, { name: 'c', scopes: 'catalog:read', dailyQuota: -1 })).toThrow(/non-negative/);
    });

    it('refuses duplicate names', () => {
        const db = seededDb();
        createKey(db, { name: 'same', scopes: 'catalog:read', dailyQuota: 1 });
        expect(() => createKey(db, { name: 'same', scopes: 'catalog:read', dailyQuota: 1 })).toThrow(/UNIQUE/);
    });
});
