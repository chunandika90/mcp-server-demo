import type { DB } from './db.js';

/** An error whose message is safe and useful to show the model. */
export class UserError extends Error {}

export interface Product {
    sku: string;
    name: string;
    category: string;
    price_cents: number;
    stock: number;
}

export interface OrderLine {
    sku: string;
    name: string;
    qty: number;
    unit_price_cents: number;
}

export interface Order {
    id: number;
    customer_id: string;
    customer_name: string;
    status: 'placed' | 'shipped' | 'cancelled';
    created_at: string;
    cancel_reason: string | null;
    total_cents: number;
    lines: OrderLine[];
}

export function searchProducts(db: DB, q: { query?: string; category?: string; inStockOnly?: boolean; limit: number }): Product[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.query) {
        where.push('(name LIKE ? ESCAPE \'\\\' OR sku LIKE ? ESCAPE \'\\\')');
        const like = `%${q.query.replace(/[\\%_]/g, c => `\\${c}`)}%`;
        params.push(like, like);
    }
    if (q.category) {
        where.push('category = ?');
        params.push(q.category);
    }
    if (q.inStockOnly) where.push('stock > 0');
    const sql = `SELECT sku, name, category, price_cents, stock FROM products
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY sku LIMIT ?`;
    return db.prepare(sql).all(...params, q.limit) as Product[];
}

export function listCategories(db: DB): string[] {
    return (db.prepare('SELECT DISTINCT category FROM products ORDER BY category').all() as { category: string }[]).map(r => r.category);
}

export function getProduct(db: DB, sku: string): Product {
    const product = db.prepare('SELECT sku, name, category, price_cents, stock FROM products WHERE sku = ?').get(sku) as Product | undefined;
    if (!product) throw new UserError(`No product with SKU "${sku}". Use search_products to find valid SKUs.`);
    return product;
}

export function checkStock(db: DB, skus: string[]): { sku: string; stock: number | null }[] {
    const stmt = db.prepare('SELECT stock FROM products WHERE sku = ?');
    return skus.map(sku => {
        const row = stmt.get(sku) as { stock: number } | undefined;
        return { sku, stock: row ? row.stock : null };
    });
}

export function getOrder(db: DB, id: number): Order {
    const order = db
        .prepare(
            `SELECT o.id, o.customer_id, c.name AS customer_name, o.status, o.created_at, o.cancel_reason
             FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?`
        )
        .get(id) as Omit<Order, 'lines' | 'total_cents'> | undefined;
    if (!order) throw new UserError(`No order with id ${id}. Use list_orders to find order ids.`);
    const lines = db
        .prepare(
            `SELECT i.sku, p.name, i.qty, i.unit_price_cents FROM order_items i
             JOIN products p ON p.sku = i.sku WHERE i.order_id = ? ORDER BY i.sku`
        )
        .all(id) as OrderLine[];
    const total_cents = lines.reduce((sum, line) => sum + line.qty * line.unit_price_cents, 0);
    return { ...order, total_cents, lines };
}

export function listOrders(
    db: DB,
    q: { status?: string; customerId?: string; from?: string; to?: string; limit: number }
): Omit<Order, 'lines' | 'cancel_reason'>[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.status) {
        where.push('o.status = ?');
        params.push(q.status);
    }
    if (q.customerId) {
        where.push('o.customer_id = ?');
        params.push(q.customerId);
    }
    if (q.from) {
        where.push('o.created_at >= ?');
        params.push(`${q.from}T00:00:00.000Z`);
    }
    if (q.to) {
        where.push('o.created_at <= ?');
        params.push(`${q.to}T23:59:59.999Z`);
    }
    const sql = `SELECT o.id, o.customer_id, c.name AS customer_name, o.status, o.created_at,
                        COALESCE(SUM(i.qty * i.unit_price_cents), 0) AS total_cents
                 FROM orders o
                 JOIN customers c ON c.id = o.customer_id
                 LEFT JOIN order_items i ON i.order_id = o.id
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 GROUP BY o.id ORDER BY o.created_at DESC, o.id DESC LIMIT ?`;
    return db.prepare(sql).all(...params, q.limit) as Omit<Order, 'lines' | 'cancel_reason'>[];
}

/** Places an order in one transaction: either every line is booked and stock drops, or nothing changes. */
export function createOrder(db: DB, input: { customerId: string; items: { sku: string; qty: number }[]; keyId?: number }, now = new Date()): Order {
    const skus = input.items.map(i => i.sku);
    if (new Set(skus).size !== skus.length) throw new UserError('Each SKU may appear only once per order; combine the quantities.');

    const id = db.transaction(() => {
        const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(input.customerId);
        if (!customer) throw new UserError(`No customer with id "${input.customerId}".`);

        const short: string[] = [];
        const priced = input.items.map(item => {
            const product = db.prepare('SELECT price_cents, stock FROM products WHERE sku = ?').get(item.sku) as
                | { price_cents: number; stock: number }
                | undefined;
            if (!product) throw new UserError(`No product with SKU "${item.sku}".`);
            if (product.stock < item.qty) short.push(`${item.sku} (requested ${item.qty}, in stock ${product.stock})`);
            return { ...item, price: product.price_cents };
        });
        if (short.length) throw new UserError(`Not enough stock: ${short.join('; ')}. Nothing was ordered.`);

        const orderId = Number(
            db
                .prepare('INSERT INTO orders (customer_id, status, created_at, created_by_key) VALUES (?, \'placed\', ?, ?)')
                .run(input.customerId, now.toISOString(), input.keyId ?? null).lastInsertRowid
        );
        const insertItem = db.prepare('INSERT INTO order_items (order_id, sku, qty, unit_price_cents) VALUES (?, ?, ?, ?)');
        const takeStock = db.prepare('UPDATE products SET stock = stock - ? WHERE sku = ?');
        for (const item of priced) {
            insertItem.run(orderId, item.sku, item.qty, item.price);
            takeStock.run(item.qty, item.sku);
        }
        return orderId;
    })();
    return getOrder(db, id);
}

/** Cancels a placed order and puts its items back in stock. Shipped orders cannot be cancelled. */
export function cancelOrder(db: DB, id: number, reason: string): Order {
    db.transaction(() => {
        const order = db.prepare('SELECT status FROM orders WHERE id = ?').get(id) as { status: string } | undefined;
        if (!order) throw new UserError(`No order with id ${id}.`);
        if (order.status !== 'placed') {
            throw new UserError(`Order ${id} is ${order.status}; only placed orders can be cancelled.`);
        }
        db.prepare('UPDATE orders SET status = \'cancelled\', cancel_reason = ? WHERE id = ?').run(reason, id);
        db.prepare(
            'UPDATE products SET stock = stock + (SELECT qty FROM order_items WHERE order_id = ? AND sku = products.sku) WHERE sku IN (SELECT sku FROM order_items WHERE order_id = ?)'
        ).run(id, id);
    })();
    return getOrder(db, id);
}

export type GroupBy = 'day' | 'week' | 'product' | 'category' | 'customer';

const GROUP_SQL: Record<GroupBy, string> = {
    day: 'substr(o.created_at, 1, 10)',
    week: "strftime('%Y-W%W', o.created_at)",
    product: 'i.sku',
    category: 'p.category',
    customer: 'o.customer_id'
};

export interface ReportRow {
    key: string;
    orders: number;
    units: number;
    revenue_cents: number;
}

/** Revenue between two dates (inclusive, UTC), cancelled orders excluded. */
export function salesReport(db: DB, q: { from: string; to: string; groupBy: GroupBy; limit: number }) {
    if (q.from > q.to) throw new UserError(`"from" (${q.from}) is after "to" (${q.to}).`);
    const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000;
    if (days > 366) throw new UserError('The range may span at most 366 days.');
    const key = GROUP_SQL[q.groupBy];
    const rows = db
        .prepare(
            `SELECT ${key} AS key, COUNT(DISTINCT o.id) AS orders, SUM(i.qty) AS units,
                    SUM(i.qty * i.unit_price_cents) AS revenue_cents
             FROM orders o
             JOIN order_items i ON i.order_id = o.id
             JOIN products p ON p.sku = i.sku
             WHERE o.status != 'cancelled' AND o.created_at >= ? AND o.created_at <= ?
             GROUP BY key
             ORDER BY ${q.groupBy === 'day' || q.groupBy === 'week' ? 'key ASC' : 'revenue_cents DESC'}
             LIMIT ?`
        )
        .all(`${q.from}T00:00:00.000Z`, `${q.to}T23:59:59.999Z`, q.limit) as ReportRow[];
    const totals = db
        .prepare(
            `SELECT COUNT(DISTINCT o.id) AS orders, COALESCE(SUM(i.qty), 0) AS units,
                    COALESCE(SUM(i.qty * i.unit_price_cents), 0) AS revenue_cents
             FROM orders o JOIN order_items i ON i.order_id = o.id
             WHERE o.status != 'cancelled' AND o.created_at >= ? AND o.created_at <= ?`
        )
        .get(`${q.from}T00:00:00.000Z`, `${q.to}T23:59:59.999Z`) as Omit<ReportRow, 'key'>;
    return { from: q.from, to: q.to, group_by: q.groupBy, totals, rows };
}
