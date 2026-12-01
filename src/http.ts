import { createServer } from 'node:http';

import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { RateLimiter } from './limits.js';
import { seed } from './seed.js';

const config = loadConfig();
const db = openDb(config.dbPath);
if (seed(db)) console.error(`Seeded sample data into ${config.dbPath}`);

const app = createApp({ db, keyRequestsPerMinute: config.keyRequestsPerMinute });
const node = toNodeHandler(app, { onerror: error => console.error('request failed:', error) });
const validateHost = hostHeaderValidation(config.allowedHosts);
const validateOrigin = originValidation(config.allowedHosts);
const ipLimiter = new RateLimiter(config.ipRequestsPerMinute);

function clientIp(req: import('node:http').IncomingMessage): string {
    if (config.trustProxy) {
        // Caddy appends the address it saw, so the last entry is the one a client cannot forge.
        const forwarded = req.headers['x-forwarded-for'];
        const last = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').pop()?.trim();
        if (last) return last;
    }
    return req.socket.remoteAddress ?? 'unknown';
}

const server = createServer((req, res) => {
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    const wait = ipLimiter.take(clientIp(req));
    if (wait > 0) {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': String(wait) });
        res.end('Too many requests from this address');
        return;
    }
    void node(req, res);
});

server.listen(config.port, config.host, () => {
    console.error(`MCP server listening on http://${config.host}:${config.port}/mcp`);
});

async function shutdown(signal: string) {
    console.error(`${signal} received, shutting down`);
    server.close();
    await app.close();
    db.close();
    process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
