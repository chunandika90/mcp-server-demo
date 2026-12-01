// Calls every tool on a running server and prints a one-line result for each.
// Usage: MCP_URL=http://127.0.0.1:3000/mcp MCP_API_KEY=mcpd_... npm run smoke
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const url = process.env.MCP_URL ?? 'http://127.0.0.1:3000/mcp';
const key = process.env.MCP_API_KEY;
if (!key) {
    console.error('Set MCP_API_KEY to a key with all scopes.');
    process.exit(1);
}

const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
console.log(`connected to ${url}, protocol era: ${client.getDiscoverResult() ? '2026-07-28' : '2025 (legacy)'}`);
console.log(`tools: ${(await client.listTools()).tools.map(t => t.name).join(', ')}\n`);

async function run(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]?.text ?? '';
    const flat = text.replace(/\s+/g, ' ');
    console.log(`${result.isError ? 'ERROR' : 'ok   '} ${name} ${JSON.stringify(args)}\n      ${flat.length > 160 ? `${flat.slice(0, 160)}…` : flat}`);
    return result.isError ? undefined : JSON.parse(text);
}

await run('search_products', { query: 'cable' });
await run('get_product', { sku: 'ELE-001' });
await run('check_stock', { skus: ['ELE-001', 'KIT-003', 'ZZZ-000'] });
await run('list_orders', { status: 'placed', limit: 3 });
await run('get_order', { order_id: 1 });
const order = await run('create_order', { customer_id: 'C001', items: [{ sku: 'ELE-001', qty: 1 }, { sku: 'OFF-002', qty: 2 }] });
if (order) await run('cancel_order', { order_id: order.id, reason: 'smoke test cleanup' });
await run('sales_report', { from: '2026-09-01', to: '2026-11-30', group_by: 'category' });
await run('get_usage');
await client.close();
