import type { DB } from './db.js';

// Sample data only. Every name below is generic and made up for the demo.
const PRODUCTS: [string, string, string, number][] = [
    ['OFF-001', 'A4 copy paper, 500 sheets', 'office', 4_500],
    ['OFF-002', 'Ballpoint pen, blue, box of 12', 'office', 2_400],
    ['OFF-003', 'Stapler, 20-sheet', 'office', 6_800],
    ['OFF-004', 'Sticky notes 76x76 mm, 6 pads', 'office', 3_200],
    ['OFF-005', 'Lever arch file, A4', 'office', 2_900],
    ['OFF-006', 'Whiteboard marker set, 4 colours', 'office', 3_900],
    ['KIT-001', 'Ceramic mug, 350 ml', 'kitchen', 3_500],
    ['KIT-002', 'Glass water bottle, 600 ml', 'kitchen', 5_900],
    ['KIT-003', 'Electric kettle, 1.7 l', 'kitchen', 24_900],
    ['KIT-004', 'Coffee filter papers, 100 pcs', 'kitchen', 1_800],
    ['KIT-005', 'Dish rack, stainless', 'kitchen', 18_500],
    ['STO-001', 'Storage box, 30 l, clear', 'storage', 8_900],
    ['STO-002', 'Archive box, A4, pack of 10', 'storage', 12_500],
    ['STO-003', 'Steel shelf, 4 tiers', 'storage', 69_000],
    ['STO-004', 'Drawer organiser, 6 compartments', 'storage', 7_400],
    ['ELE-001', 'USB-C cable, 1 m', 'electronics', 4_900],
    ['ELE-002', 'Power strip, 4 sockets, 2 m', 'electronics', 11_900],
    ['ELE-003', 'Wireless mouse', 'electronics', 15_900],
    ['ELE-004', 'Laptop stand, aluminium', 'electronics', 28_500],
    ['ELE-005', 'HDMI cable, 2 m', 'electronics', 5_500],
    ['ELE-006', 'AA batteries, pack of 8', 'electronics', 6_900],
    ['CLN-001', 'Microfibre cloth, pack of 5', 'cleaning', 3_900],
    ['CLN-002', 'Hand soap refill, 1 l', 'cleaning', 4_200],
    ['CLN-003', 'Trash bags, 60 l, roll of 20', 'cleaning', 2_700],
    ['CLN-004', 'Floor mop with bucket', 'cleaning', 21_000]
];

const CITIES = ['Jakarta', 'Bandung', 'Surabaya', 'Medan', 'Semarang', 'Makassar'];

/** mulberry32: small seeded PRNG so the sample data is the same on every machine. */
function prng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export const SEED_START = '2026-09-01';
export const SEED_DAYS = 91;
export const SEED_ORDERS = 240;

/** Fills the catalog, customers and order history. Does nothing if products already exist. */
export function seed(db: DB): boolean {
    const count = db.prepare('SELECT COUNT(*) AS n FROM products').get() as { n: number };
    if (count.n > 0) return false;

    const rand = prng(20261201);
    const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)]!;

    const insertProduct = db.prepare('INSERT INTO products (sku, name, category, price_cents, stock) VALUES (?, ?, ?, ?, ?)');
    const insertCustomer = db.prepare('INSERT INTO customers (id, name, city) VALUES (?, ?, ?)');
    const insertOrder = db.prepare('INSERT INTO orders (customer_id, status, created_at) VALUES (?, ?, ?)');
    const insertItem = db.prepare('INSERT INTO order_items (order_id, sku, qty, unit_price_cents) VALUES (?, ?, ?, ?)');

    db.transaction(() => {
        for (const [sku, name, category, price] of PRODUCTS) {
            insertProduct.run(sku, name, category, price, 20 + Math.floor(rand() * 180));
        }
        const customers: string[] = [];
        for (let i = 1; i <= 12; i++) {
            const id = `C${String(i).padStart(3, '0')}`;
            customers.push(id);
            insertCustomer.run(id, `Sample Customer ${String(i).padStart(2, '0')}`, pick(CITIES));
        }

        const start = Date.parse(`${SEED_START}T00:00:00Z`);
        for (let i = 0; i < SEED_ORDERS; i++) {
            const ts = new Date(start + Math.floor(rand() * SEED_DAYS * 86_400_000));
            const roll = rand();
            const status = roll < 0.08 ? 'cancelled' : roll < 0.75 ? 'shipped' : 'placed';
            const orderId = Number(insertOrder.run(pick(customers), status, ts.toISOString()).lastInsertRowid);
            const lines = 1 + Math.floor(rand() * 3);
            const used = new Set<string>();
            for (let l = 0; l < lines; l++) {
                const [sku, , , price] = pick(PRODUCTS);
                if (used.has(sku)) continue;
                used.add(sku);
                insertItem.run(orderId, sku, 1 + Math.floor(rand() * 5), price);
            }
        }
    })();
    return true;
}
