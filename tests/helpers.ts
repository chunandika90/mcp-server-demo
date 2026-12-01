import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import type { DB } from '../src/db.js';
import { openDb } from '../src/db.js';
import { createKey } from '../src/keys.js';
import { seed } from '../src/seed.js';

export function seededDb(): DB {
    const db = openDb(':memory:');
    seed(db);
    return db;
}

export function addKey(db: DB, name: string, scopes = 'catalog:read orders:read orders:write reports:read', dailyQuota = 500) {
    return createKey(db, { name, scopes, dailyQuota }).key;
}

/** Connects a real MCP client to an in-process fetch handler; no socket is opened. */
export async function connect(app: { fetch: (r: Request) => Promise<Response> }, key: string, mode: 'auto' | 'legacy' = 'auto') {
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        requestInit: { headers: { Authorization: `Bearer ${key}` } },
        fetch: (url, init) => app.fetch(new Request(url, init))
    });
    const client = new Client(
        { name: 'test-client', version: '1.0.0' },
        mode === 'auto' ? { versionNegotiation: { mode: 'auto' } } : undefined
    );
    await client.connect(transport);
    return client;
}

/** Calls a tool and parses the JSON text block it returns. */
export async function call<T = any>(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    const text = content[0]?.text ?? '';
    return { isError: result.isError === true, text, data: result.isError ? undefined : (JSON.parse(text) as T) };
}
