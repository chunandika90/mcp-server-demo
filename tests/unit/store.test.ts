import { describe, expect, it } from 'vitest';

import { openDb } from '../../src/db.js';
import { SEED_ORDERS, seed } from '../../src/seed.js';
import * as store from '../../src/store.js';
import { seededDb } from '../helpers.js';

const stockOf = (db: ReturnType<typeof seededDb>, sku: string) => store.getProduct(db, sku).stock;

describe('seed', () => {
    it('is deterministic and runs only once', () => {
        const a = seededDb();
        const b = seededDb();
        const dump = (db: typeof a) => JSON.stringify(db.prepare('SELECT * FROM order_items ORDER BY order_id, sku').all());
        expect(dump(a)).toBe(dump(b));
        expect(seed(a)).toBe(false);
        expect((a.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n).toBe(SEED_ORDERS);
    });
});

describe('catalog', () => {
    it('searches by name, SKU and category, case-insensitively', () => {
        const db = seededDb();
        expect(store.searchProducts(db, { query: 'MUG', limit: 10 }).map(p => p.sku)).toEqual(['KIT-001']);
        expect(store.searchProducts(db, { query: 'ele-00', limit: 3 })).toHaveLength(3);
        expect(store.searchProducts(db, { category: 'cleaning', limit: 50 }).every(p => p.category === 'cleaning')).toBe(true);
    });

    it('treats % and _ in the query as plain text', () => {
        const db = seededDb();
        expect(store.searchProducts(db, { query: '%', limit: 50 })).toEqual([]);
        expect(store.searchProducts(db, { query: '_', limit: 50 })).toEqual([]);
    });

    it('reports unknown SKUs', () => {
        const db = seededDb();
        expect(() => store.getProduct(db, 'XXX-999')).toThrow(store.UserError);
        expect(store.checkStock(db, ['OFF-001', 'XXX-999'])[1]).toEqual({ sku: 'XXX-999', stock: null });
    });
});

describe('orders', () => {
    it('creates an order, takes stock and prices it from the catalog', () => {
        const db = seededDb();
        const before = stockOf(db, 'OFF-001');
        const order = store.createOrder(db, { customerId: 'C001', items: [{ sku: 'OFF-001', qty: 2 }, { sku: 'KIT-001', qty: 1 }] });
        expect(order.status).toBe('placed');
        expect(order.total_cents).toBe(2 * 4_500 + 3_500);
        expect(stockOf(db, 'OFF-001')).toBe(before - 2);
    });

    it('changes nothing when one line is short', () => {
        const db = seededDb();
        const orders = () => (db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n;
        const countBefore = orders();
        const stockBefore = stockOf(db, 'OFF-001');
        const huge = stockOf(db, 'KIT-001') + 1;
        expect(() =>
            store.createOrder(db, { customerId: 'C001', items: [{ sku: 'OFF-001', qty: 1 }, { sku: 'KIT-001', qty: huge }] })
        ).toThrow(/Not enough stock: KIT-001/);
        expect(orders()).toBe(countBefore);
        expect(stockOf(db, 'OFF-001')).toBe(stockBefore);
    });

    it('rejects unknown customers, unknown SKUs and repeated SKUs', () => {
        const db = seededDb();
        expect(() => store.createOrder(db, { customerId: 'C999', items: [{ sku: 'OFF-001', qty: 1 }] })).toThrow(/No customer/);
        expect(() => store.createOrder(db, { customerId: 'C001', items: [{ sku: 'XXX-001', qty: 1 }] })).toThrow(/No product/);
        expect(() =>
            store.createOrder(db, { customerId: 'C001', items: [{ sku: 'OFF-001', qty: 1 }, { sku: 'OFF-001', qty: 1 }] })
        ).toThrow(/only once/);
    });

    it('cancels a placed order once and restocks it', () => {
        const db = seededDb();
        const before = stockOf(db, 'STO-001');
        const order = store.createOrder(db, { customerId: 'C002', items: [{ sku: 'STO-001', qty: 3 }] });
        const cancelled = store.cancelOrder(db, order.id, 'customer changed mind');
        expect(cancelled.status).toBe('cancelled');
        expect(cancelled.cancel_reason).toBe('customer changed mind');
        expect(stockOf(db, 'STO-001')).toBe(before);
        expect(() => store.cancelOrder(db, order.id, 'again')).toThrow(/is cancelled/);
    });

    it('refuses to cancel a shipped order', () => {
        const db = seededDb();
        const shipped = db.prepare("SELECT id FROM orders WHERE status = 'shipped' LIMIT 1").get() as { id: number };
        expect(() => store.cancelOrder(db, shipped.id, 'too late')).toThrow(/is shipped/);
    });

    it('filters and orders the list', () => {
        const db = seededDb();
        const rows = store.listOrders(db, { status: 'cancelled', from: '2026-10-01', to: '2026-10-31', limit: 100 });
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(r => r.status === 'cancelled' && r.created_at.startsWith('2026-10'))).toBe(true);
        const sorted = [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at));
        expect(rows).toEqual(sorted);
    });
});

describe('salesReport', () => {
    it('totals match the sum of the rows and skip cancelled orders', () => {
        const db = seededDb();
        const report = store.salesReport(db, { from: '2026-09-01', to: '2026-11-30', groupBy: 'category', limit: 50 });
        const sum = report.rows.reduce((s, r) => s + r.revenue_cents, 0);
        expect(sum).toBe(report.totals.revenue_cents);

        const manual = db
            .prepare(
                `SELECT SUM(i.qty * i.unit_price_cents) AS c FROM order_items i JOIN orders o ON o.id = i.order_id
                 WHERE o.status != 'cancelled'`
            )
            .get() as { c: number };
        expect(report.totals.revenue_cents).toBe(manual.c);
    });

    it('groups by day in date order', () => {
        const db = seededDb();
        const { rows } = store.salesReport(db, { from: '2026-11-01', to: '2026-11-07', groupBy: 'day', limit: 50 });
        expect(rows.map(r => r.key)).toEqual([...rows.map(r => r.key)].sort());
        expect(rows.every(r => r.key >= '2026-11-01' && r.key <= '2026-11-07')).toBe(true);
    });

    it('rejects reversed and over-long ranges', () => {
        const db = openDb(':memory:');
        expect(() => store.salesReport(db, { from: '2026-02-01', to: '2026-01-01', groupBy: 'day', limit: 5 })).toThrow(/after/);
        expect(() => store.salesReport(db, { from: '2024-01-01', to: '2026-01-01', groupBy: 'day', limit: 5 })).toThrow(/366/);
    });
});
