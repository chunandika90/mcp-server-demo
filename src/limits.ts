import type { DB } from './db.js';

export type Clock = () => number;

/**
 * Token bucket per key: `perMinute` tokens refill evenly over a minute and the
 * bucket holds at most `perMinute`, so a client can burst up to one minute's worth.
 * In memory on purpose: one process serves the demo, and a restart forgiving
 * the last minute is harmless. Several processes would need a shared store.
 */
export class RateLimiter {
    private buckets = new Map<string, { tokens: number; updated: number }>();

    constructor(
        private perMinute: number,
        private now: Clock = Date.now
    ) {}

    /** Takes one token. Returns 0 when allowed, otherwise the seconds to wait. */
    take(id: string): number {
        if (this.perMinute === 0) return 0;
        const now = this.now();
        const ratePerMs = this.perMinute / 60_000;
        if (this.buckets.size >= MAX_BUCKETS) this.prune(now);
        const bucket = this.buckets.get(id) ?? { tokens: this.perMinute, updated: now };
        bucket.tokens = Math.min(this.perMinute, bucket.tokens + (now - bucket.updated) * ratePerMs);
        bucket.updated = now;
        this.buckets.set(id, bucket);
        if (bucket.tokens >= 1) {
            bucket.tokens -= 1;
            return 0;
        }
        return Math.ceil((1 - bucket.tokens) / ratePerMs / 1000);
    }

    /** Drops buckets idle for a minute or more: they are full again, so forgetting them changes nothing. */
    private prune(now: number) {
        for (const [id, bucket] of this.buckets) {
            if (now - bucket.updated >= 60_000) this.buckets.delete(id);
        }
    }

    get size() {
        return this.buckets.size;
    }
}

/** Caps memory when many distinct IPs (for example a scan) hit the per-IP limiter. */
const MAX_BUCKETS = 10_000;

export function utcDay(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Daily cost units per key, stored in SQLite so the budget survives restarts.
 * The check and the increment are one UPDATE, so two parallel calls cannot
 * both spend the last units.
 */
export class Quota {
    constructor(
        private db: DB,
        private now: Clock = Date.now
    ) {}

    used(keyId: number): number {
        const row = this.db.prepare('SELECT units FROM usage WHERE key_id = ? AND day = ?').get(keyId, utcDay(this.now())) as
            | { units: number }
            | undefined;
        return row?.units ?? 0;
    }

    charge(keyId: number, limit: number, cost: number): { ok: boolean; used: number } {
        const day = utcDay(this.now());
        if (cost === 0) return { ok: true, used: this.used(keyId) };
        this.db.prepare('INSERT OR IGNORE INTO usage (key_id, day, units) VALUES (?, ?, 0)').run(keyId, day);
        const info = this.db
            .prepare('UPDATE usage SET units = units + ? WHERE key_id = ? AND day = ? AND units + ? <= ?')
            .run(cost, keyId, day, cost, limit);
        return { ok: info.changes === 1, used: this.used(keyId) };
    }

    refund(keyId: number, cost: number): void {
        if (cost === 0) return;
        this.db
            .prepare('UPDATE usage SET units = MAX(0, units - ?) WHERE key_id = ? AND day = ?')
            .run(cost, keyId, utcDay(this.now()));
    }
}
