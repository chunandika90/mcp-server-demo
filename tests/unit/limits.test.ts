import { describe, expect, it } from 'vitest';

import { createKey } from '../../src/keys.js';
import { Quota, RateLimiter, utcDay } from '../../src/limits.js';
import { seededDb } from '../helpers.js';

describe('RateLimiter', () => {
    it('allows a burst of perMinute requests, then asks the caller to wait', () => {
        let now = 0;
        const limiter = new RateLimiter(3, () => now);
        expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([0, 0, 0]);
        expect(limiter.take('a')).toBe(20);
    });

    it('refills over time', () => {
        let now = 0;
        const limiter = new RateLimiter(60, () => now);
        for (let i = 0; i < 60; i++) limiter.take('a');
        expect(limiter.take('a')).toBe(1);
        now += 1000;
        expect(limiter.take('a')).toBe(0);
    });

    it('keeps one bucket per id', () => {
        const limiter = new RateLimiter(1, () => 0);
        expect(limiter.take('a')).toBe(0);
        expect(limiter.take('b')).toBe(0);
        expect(limiter.take('a')).toBeGreaterThan(0);
    });

    it('forgets idle buckets once it tracks many ids', () => {
        let now = 0;
        const limiter = new RateLimiter(5, () => now);
        for (let i = 0; i < 10_000; i++) limiter.take(`ip-${i}`);
        expect(limiter.size).toBe(10_000);
        now += 60_000;
        limiter.take('new');
        expect(limiter.size).toBe(1);
    });

    it('treats 0 as no limit', () => {
        const limiter = new RateLimiter(0, () => 0);
        for (let i = 0; i < 1000; i++) expect(limiter.take('a')).toBe(0);
    });
});

describe('Quota', () => {
    const setup = () => {
        const db = seededDb();
        const { id } = createKey(db, { name: 'q', scopes: 'catalog:read', dailyQuota: 10 });
        return { db, id };
    };

    it('charges until the limit and refuses the call that would exceed it', () => {
        const { db, id } = setup();
        const quota = new Quota(db, () => Date.parse('2026-12-01T10:00:00Z'));
        expect(quota.charge(id, 10, 5)).toEqual({ ok: true, used: 5 });
        expect(quota.charge(id, 10, 5)).toEqual({ ok: true, used: 10 });
        expect(quota.charge(id, 10, 1)).toEqual({ ok: false, used: 10 });
    });

    it('does not let a large call overspend even when units remain', () => {
        const { db, id } = setup();
        const quota = new Quota(db, () => 0);
        quota.charge(id, 10, 8);
        expect(quota.charge(id, 10, 5).ok).toBe(false);
        expect(quota.charge(id, 10, 2).ok).toBe(true);
    });

    it('refunds and never goes below zero', () => {
        const { db, id } = setup();
        const quota = new Quota(db, () => 0);
        quota.charge(id, 10, 3);
        quota.refund(id, 5);
        expect(quota.used(id)).toBe(0);
    });

    it('starts a new budget each UTC day', () => {
        const { db, id } = setup();
        let now = Date.parse('2026-12-01T23:59:00Z');
        const quota = new Quota(db, () => now);
        expect(quota.charge(id, 10, 10).ok).toBe(true);
        expect(quota.charge(id, 10, 1).ok).toBe(false);
        now = Date.parse('2026-12-02T00:00:30Z');
        expect(quota.charge(id, 10, 1)).toEqual({ ok: true, used: 1 });
    });

    it('free calls pass even with an empty budget', () => {
        const { db, id } = setup();
        const quota = new Quota(db, () => 0);
        expect(quota.charge(id, 0, 0).ok).toBe(true);
    });
});

describe('utcDay', () => {
    it('uses UTC, not local time', () => {
        expect(utcDay(Date.parse('2026-12-01T23:30:00-05:00'))).toBe('2026-12-02');
    });
});
