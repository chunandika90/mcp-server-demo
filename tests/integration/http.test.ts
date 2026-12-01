import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import type { DB } from '../../src/db.js';
import { TOOL_COST } from '../../src/server.js';
import { addKey, call, connect, seededDb } from '../helpers.js';

const ALL_TOOLS = Object.keys(TOOL_COST).sort();
const open: { close(): Promise<void> }[] = [];

function makeApp(db: DB, keyRequestsPerMinute = 1000, now?: () => number) {
    const app = createApp({ db, keyRequestsPerMinute, now });
    open.push(app);
    return app;
}

async function client(app: ReturnType<typeof makeApp>, key: string, mode?: 'auto' | 'legacy'): Promise<Client> {
    const c = await connect(app, key, mode);
    open.unshift(c);
    return c;
}

afterEach(async () => {
    while (open.length) await open.shift()!.close();
});

const mcpPost = (key?: string) =>
    new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            ...(key ? { Authorization: `Bearer ${key}` } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });

describe('HTTP auth', () => {
    it('answers 401 with a Bearer challenge when the key is missing or wrong, and audits it', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const missing = await app.fetch(mcpPost());
        expect(missing.status).toBe(401);
        expect(missing.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
        expect((await app.fetch(mcpPost('mcpd_wrong'))).status).toBe(401);

        const audit = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'auth_failed'").get() as { n: number };
        expect(audit.n).toBe(2);
    });

    it('stops accepting a key right after it is revoked', async () => {
        const db = seededDb();
        const key = addKey(db, 'soon-revoked');
        const app = makeApp(db);
        expect((await app.fetch(mcpPost(key))).status).toBe(200);
        db.prepare("UPDATE api_keys SET revoked_at = 'now' WHERE name = 'soon-revoked'").run();
        expect((await app.fetch(mcpPost(key))).status).toBe(401);
    });

    it('serves /healthz without a key and 404s other paths', async () => {
        const app = makeApp(seededDb());
        const health = await app.fetch(new Request('http://localhost/healthz'));
        expect(await health.json()).toEqual({ ok: true, version: '1.0.0' });
        expect((await app.fetch(new Request('http://localhost/other'))).status).toBe(404);
    });
});

describe('tools over MCP', () => {
    it('lists only the tools the key is scoped for', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const full = await client(app, addKey(db, 'full'));
        expect((await full.listTools()).tools.map(t => t.name).sort()).toEqual(ALL_TOOLS);

        const readOnly = await client(app, addKey(db, 'catalog-only', 'catalog:read'));
        expect((await readOnly.listTools()).tools.map(t => t.name).sort()).toEqual(['check_stock', 'get_product', 'get_usage', 'search_products']);
        await expect(
            readOnly.callTool({ name: 'create_order', arguments: { customer_id: 'C001', items: [{ sku: 'OFF-001', qty: 1 }] } })
        ).rejects.toThrow(/Tool create_order not found/);
    });

    it('calls every tool and returns the expected data', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const c = await client(app, addKey(db, 'full'));

        const search = await call(c, 'search_products', { query: 'cable' });
        expect(search.data.map((p: { sku: string }) => p.sku)).toEqual(['ELE-001', 'ELE-005']);

        const product = await call(c, 'get_product', { sku: 'ELE-001' });
        expect(product.data).toMatchObject({ sku: 'ELE-001', price_cents: 4_900 });

        const stock = await call(c, 'check_stock', { skus: ['ELE-001', 'ZZZ-000'] });
        expect(stock.data).toEqual([{ sku: 'ELE-001', stock: product.data.stock }, { sku: 'ZZZ-000', stock: null }]);

        const created = await call(c, 'create_order', { customer_id: 'C003', items: [{ sku: 'ELE-001', qty: 2 }] });
        expect(created.data).toMatchObject({ status: 'placed', total_cents: 9_800 });
        expect((await call(c, 'get_product', { sku: 'ELE-001' })).data.stock).toBe(product.data.stock - 2);

        const listed = await call(c, 'list_orders', { customer_id: 'C003', limit: 1 });
        expect(listed.data[0].id).toBe(created.data.id);

        const fetched = await call(c, 'get_order', { order_id: created.data.id });
        expect(fetched.data.lines).toEqual([{ sku: 'ELE-001', name: 'USB-C cable, 1 m', qty: 2, unit_price_cents: 4_900 }]);

        const cancelled = await call(c, 'cancel_order', { order_id: created.data.id, reason: 'test run' });
        expect(cancelled.data.status).toBe('cancelled');

        const report = await call(c, 'sales_report', { from: '2026-09-01', to: '2026-11-30', group_by: 'category' });
        expect(report.data.rows.length).toBe(5);

        const usage = await call(c, 'get_usage');
        const expectedUnits = 1 + 1 + 1 + 5 + 1 + 1 + 1 + 5 + 3;
        expect(usage.data).toMatchObject({ key: 'full', used_today: expectedUnits, remaining_today: 500 - expectedUnits });
    });

    it('works for a client on the 2025 protocol too', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const legacy = await client(app, addKey(db, 'old-client'), 'legacy');
        expect(legacy.getDiscoverResult()).toBeUndefined();
        expect((await call(legacy, 'get_product', { sku: 'OFF-001' })).data.sku).toBe('OFF-001');
    });

    it('returns schema errors and business errors to the model without charging for them', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const c = await client(app, addKey(db, 'full'));

        const badSku = await call(c, 'get_product', { sku: 'not a sku' });
        expect(badSku.isError).toBe(true);
        expect(badSku.text).toMatch(/SKU format is ABC-123/);

        const missing = await call(c, 'get_order', { order_id: 999_999 });
        expect(missing).toMatchObject({ isError: true, text: expect.stringMatching(/No order with id 999999/) });

        expect((await call(c, 'get_usage')).data.used_today).toBe(0);
    });
});

describe('quota, rate limit and audit', () => {
    it('refuses calls once the daily quota is spent', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const c = await client(app, addKey(db, 'small', 'catalog:read orders:write', 7));

        expect((await call(c, 'create_order', { customer_id: 'C001', items: [{ sku: 'OFF-001', qty: 1 }] })).isError).toBe(false);
        expect((await call(c, 'get_product', { sku: 'OFF-001' })).isError).toBe(false);
        const refused = await call(c, 'create_order', { customer_id: 'C001', items: [{ sku: 'OFF-001', qty: 1 }] });
        expect(refused.isError).toBe(true);
        expect(refused.text).toMatch(/Daily quota used up: 6 of 7 units spent, this call needs 5/);
        expect((await call(c, 'get_product', { sku: 'OFF-001' })).isError).toBe(false);
        expect((await call(c, 'get_usage')).data.remaining_today).toBe(0);
    });

    it('answers 429 with Retry-After when a key sends too many requests', async () => {
        const db = seededDb();
        const key = addKey(db, 'busy');
        const app = makeApp(db, 2, () => 0);
        expect((await app.fetch(mcpPost(key))).status).toBe(200);
        expect((await app.fetch(mcpPost(key))).status).toBe(200);
        const limited = await app.fetch(mcpPost(key));
        expect(limited.status).toBe(429);
        expect(limited.headers.get('Retry-After')).toBe('30');
        expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'rate_limited'").get()).toEqual({ n: 1 });
    });

    it('writes one audit row per tool call with key, args, outcome and cost', async () => {
        const db = seededDb();
        const app = makeApp(db);
        const c = await client(app, addKey(db, 'audited'));
        await call(c, 'get_product', { sku: 'OFF-002' });
        await call(c, 'get_order', { order_id: 999_999 });

        const rows = db.prepare("SELECT key_id, tool, args, outcome, cost, detail FROM audit_log WHERE event = 'tool_call' ORDER BY id").all();
        expect(rows).toEqual([
            { key_id: 1, tool: 'get_product', args: '{"sku":"OFF-002"}', outcome: 'ok', cost: 1, detail: null },
            { key_id: 1, tool: 'get_order', args: '{"order_id":999999}', outcome: 'error', cost: 0, detail: expect.stringMatching(/No order/) }
        ]);
    });
});
