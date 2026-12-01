import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { openDb } from '../../src/db.js';
import { createKey } from '../../src/keys.js';
import { seed } from '../../src/seed.js';

// These tests start the real entry points as child processes, the way a host or a VPS would.
const dir = mkdtempSync(join(tmpdir(), 'mcp-demo-'));
const dbPath = join(dir, 'test.db');
let key = '';

beforeAll(() => {
    const db = openDb(dbPath);
    seed(db);
    key = createKey(db, { name: 'process-test', scopes: 'catalog:read reports:read', dailyQuota: 100 }).key;
    db.close();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('stdio entry point', () => {
    it('serves tools to a client that spawns it', async () => {
        const client = new Client({ name: 'stdio-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
        await client.connect(
            new StdioClientTransport({
                command: process.execPath,
                args: ['--import', 'tsx', 'src/stdio.ts'],
                env: { PATH: process.env.PATH ?? '', MCP_DB_PATH: dbPath, MCP_API_KEY: key },
                stderr: 'ignore'
            })
        );
        const tools = (await client.listTools()).tools.map(t => t.name).sort();
        expect(tools).toEqual(['check_stock', 'get_product', 'get_usage', 'sales_report', 'search_products']);
        const result = await client.callTool({ name: 'get_product', arguments: { sku: 'OFF-003' } });
        expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({ sku: 'OFF-003', name: 'Stapler, 20-sheet' });
        await client.close();
    });

    it('exits with an error when the key is wrong', async () => {
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/stdio.ts'], {
            env: { PATH: process.env.PATH ?? '', MCP_DB_PATH: dbPath, MCP_API_KEY: 'mcpd_wrong' }
        });
        let stderr = '';
        child.stderr.on('data', chunk => (stderr += chunk));
        const code = await new Promise(resolve => child.on('exit', resolve));
        expect(code).toBe(1);
        expect(stderr).toMatch(/MCP_API_KEY is missing, unknown or revoked/);
    });
});

describe('HTTP entry point', () => {
    const port = 3900 + Math.floor(Math.random() * 90);
    let child: ReturnType<typeof spawn>;

    beforeAll(async () => {
        child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
            env: { PATH: process.env.PATH ?? '', MCP_DB_PATH: dbPath, MCP_PORT: String(port), MCP_IP_RPM: '1000' },
            stdio: ['ignore', 'ignore', 'pipe']
        });
        await new Promise<void>((resolve, reject) => {
            child.stderr!.on('data', chunk => String(chunk).includes('listening') && resolve());
            child.on('exit', code => reject(new Error(`server exited with ${code}`)));
        });
    });

    afterAll(() => {
        child.kill('SIGTERM');
    });

    it('serves an MCP client over a real socket', async () => {
        const client = new Client({ name: 'http-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
                requestInit: { headers: { Authorization: `Bearer ${key}` } }
            })
        );
        const result = await client.callTool({ name: 'sales_report', arguments: { from: '2026-11-01', to: '2026-11-30' } });
        expect(result.isError).toBeFalsy();
        await client.close();
    });

    it('rejects a Host header it does not serve (DNS rebinding guard)', async () => {
        // fetch() does not let a caller set Host, so this one uses node:http directly.
        const status = await new Promise(resolve =>
            request({ host: '127.0.0.1', port, path: '/healthz', headers: { Host: 'evil.example' } }, res => {
                res.resume();
                resolve(res.statusCode);
            }).end()
        );
        expect(status).toBe(403);
    });

    it('rejects a browser Origin it does not serve', async () => {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { Origin: 'https://evil.example' } });
        expect(res.status).toBe(403);
    });
});
