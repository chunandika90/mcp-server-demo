import type { CallToolResult } from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { writeAudit } from './audit.js';
import type { DB } from './db.js';
import type { Caller, Scope } from './keys.js';
import { Quota } from './limits.js';
import * as store from './store.js';

export const SERVER_NAME = 'mcp-server-demo';
export const SERVER_VERSION = '1.0.0';

/** Cost in quota units per call. Writes cost more than reads because they lock rows and change state. */
export const TOOL_COST = {
    search_products: 1,
    get_product: 1,
    check_stock: 1,
    list_orders: 1,
    get_order: 1,
    sales_report: 3,
    create_order: 5,
    cancel_order: 5,
    get_usage: 0
} as const;

type ToolName = keyof typeof TOOL_COST;

export interface ServerDeps {
    db: DB;
    caller: Caller;
    quota?: Quota;
}

function text(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function failure(message: string): CallToolResult {
    return { content: [{ type: 'text', text: message }], isError: true };
}

const sku = z.string().regex(/^[A-Z]{3}-\d{3}$/, 'SKU format is ABC-123').describe('Product SKU, e.g. OFF-001');
const isoDate = z.iso.date().describe('Date as YYYY-MM-DD (UTC)');

const INSTRUCTIONS = `Sample shop data: a product catalog, customers and orders. All money is in integer cents.
Find SKUs with search_products before calling get_product or create_order.
Every call except get_usage spends units from the API key's daily quota; get_usage shows what is left.`;

/**
 * Builds one server instance for one caller. Only the tools the caller's
 * scopes allow are registered, so a read-only key never sees create_order.
 */
export function buildServer({ db, caller, quota = new Quota(db) }: ServerDeps): McpServer {
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
    const allowed = (scope: Scope | null) => scope === null || caller.scopes.includes(scope);

    /** Wraps a handler with the quota check, the audit log and error mapping. */
    const guarded =
        <A>(tool: ToolName, run: (args: A) => unknown) =>
        async (args: A): Promise<CallToolResult> => {
            const cost = TOOL_COST[tool];
            const started = performance.now();
            const charge = quota.charge(caller.keyId, caller.dailyQuota, cost);
            if (!charge.ok) {
                writeAudit(db, { keyId: caller.keyId, event: 'tool_call', tool, args, outcome: 'quota_exceeded', cost: 0 });
                return failure(
                    `Daily quota used up: ${charge.used} of ${caller.dailyQuota} units spent, this call needs ${cost}. ` +
                        'The quota resets at 00:00 UTC.'
                );
            }
            try {
                const result = text(await run(args));
                writeAudit(db, { keyId: caller.keyId, event: 'tool_call', tool, args, outcome: 'ok', cost, durationMs: performance.now() - started });
                return result;
            } catch (error) {
                quota.refund(caller.keyId, cost);
                const expected = error instanceof store.UserError;
                const message = error instanceof Error ? error.message : String(error);
                const auditId = writeAudit(db, {
                    keyId: caller.keyId,
                    event: 'tool_call',
                    tool,
                    args,
                    outcome: 'error',
                    durationMs: performance.now() - started,
                    detail: message
                });
                if (expected) return failure(message);
                console.error(`[audit ${auditId}] ${tool} failed:`, error);
                return failure(`Internal error (audit id ${auditId}). The call was not charged.`);
            }
        };

    if (allowed('catalog:read')) {
        server.registerTool(
            'search_products',
            {
                title: 'Search products',
                description: `Search the catalog by name or SKU. Categories: ${store.listCategories(db).join(', ')}.`,
                inputSchema: z.object({
                    query: z.string().max(100).optional().describe('Text to match in the product name or SKU'),
                    category: z.string().max(40).optional(),
                    in_stock_only: z.boolean().default(false),
                    limit: z.number().int().min(1).max(50).default(10)
                }),
                annotations: { readOnlyHint: true }
            },
            guarded('search_products', ({ query, category, in_stock_only, limit }) =>
                store.searchProducts(db, { query, category, inStockOnly: in_stock_only, limit })
            )
        );

        server.registerTool(
            'get_product',
            {
                title: 'Get product',
                description: 'Get one product by SKU, including price and current stock.',
                inputSchema: z.object({ sku }),
                annotations: { readOnlyHint: true }
            },
            guarded('get_product', ({ sku }) => store.getProduct(db, sku))
        );

        server.registerTool(
            'check_stock',
            {
                title: 'Check stock',
                description: 'Check stock for up to 25 SKUs at once. Unknown SKUs come back with stock null.',
                inputSchema: z.object({ skus: z.array(sku).min(1).max(25) }),
                annotations: { readOnlyHint: true }
            },
            guarded('check_stock', ({ skus }) => store.checkStock(db, skus))
        );
    }

    if (allowed('orders:read')) {
        server.registerTool(
            'list_orders',
            {
                title: 'List orders',
                description: 'List orders, newest first, with their totals. Filter by status, customer and date range.',
                inputSchema: z.object({
                    status: z.enum(['placed', 'shipped', 'cancelled']).optional(),
                    customer_id: z.string().max(10).optional().describe('Customer id, e.g. C001'),
                    from: isoDate.optional(),
                    to: isoDate.optional(),
                    limit: z.number().int().min(1).max(100).default(20)
                }),
                annotations: { readOnlyHint: true }
            },
            guarded('list_orders', ({ status, customer_id, from, to, limit }) =>
                store.listOrders(db, { status, customerId: customer_id, from, to, limit })
            )
        );

        server.registerTool(
            'get_order',
            {
                title: 'Get order',
                description: 'Get one order with its lines and total.',
                inputSchema: z.object({ order_id: z.number().int().positive() }),
                annotations: { readOnlyHint: true }
            },
            guarded('get_order', ({ order_id }) => store.getOrder(db, order_id))
        );
    }

    if (allowed('orders:write')) {
        server.registerTool(
            'create_order',
            {
                title: 'Create order',
                description: 'Place an order for a customer. Stock is reserved at once; if any line is short, nothing is ordered.',
                inputSchema: z.object({
                    customer_id: z.string().max(10).describe('Customer id, e.g. C001'),
                    items: z
                        .array(z.object({ sku, qty: z.number().int().min(1).max(100) }))
                        .min(1)
                        .max(20)
                }),
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
            },
            guarded('create_order', ({ customer_id, items }) => store.createOrder(db, { customerId: customer_id, items, keyId: caller.keyId }))
        );

        server.registerTool(
            'cancel_order',
            {
                title: 'Cancel order',
                description: 'Cancel a placed order and return its items to stock. Shipped orders cannot be cancelled.',
                inputSchema: z.object({
                    order_id: z.number().int().positive(),
                    reason: z.string().min(3).max(200)
                }),
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
            },
            guarded('cancel_order', ({ order_id, reason }) => store.cancelOrder(db, order_id, reason))
        );
    }

    if (allowed('reports:read')) {
        server.registerTool(
            'sales_report',
            {
                title: 'Sales report',
                description: 'Revenue, units and order count for a date range (inclusive, max 366 days), grouped by day, week, product, category or customer. Cancelled orders are excluded.',
                inputSchema: z.object({
                    from: isoDate,
                    to: isoDate,
                    group_by: z.enum(['day', 'week', 'product', 'category', 'customer']).default('category'),
                    limit: z.number().int().min(1).max(366).default(50)
                }),
                annotations: { readOnlyHint: true }
            },
            guarded('sales_report', ({ from, to, group_by, limit }) => store.salesReport(db, { from, to, groupBy: group_by, limit }))
        );
    }

    server.registerTool(
        'get_usage',
        {
            title: 'Get usage',
            description: "Show this API key's scopes, daily quota, units used today and the cost of each tool. Free to call.",
            inputSchema: z.object({}),
            annotations: { readOnlyHint: true }
        },
        guarded('get_usage', () => {
            const used = quota.used(caller.keyId);
            return {
                key: caller.name,
                scopes: caller.scopes,
                daily_quota: caller.dailyQuota,
                used_today: used,
                remaining_today: Math.max(0, caller.dailyQuota - used),
                resets: '00:00 UTC',
                tool_costs: TOOL_COST
            };
        })
    );

    return server;
}
