import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { findCaller } from './keys.js';
import { seed } from './seed.js';
import { buildServer } from './server.js';

// stdout carries the protocol, so every message here goes to stderr.
const config = loadConfig();
const db = openDb(config.dbPath);
if (seed(db)) console.error(`Seeded sample data into ${config.dbPath}`);

const key = process.env.MCP_API_KEY;
const caller = key ? findCaller(db, key) : undefined;
if (!caller) {
    console.error('MCP_API_KEY is missing, unknown or revoked. Create one with: npm run keys -- create --name <name>');
    process.exit(1);
}

serveStdio(() => buildServer({ db, caller }), { onerror: error => console.error('stdio error:', error) });
console.error(`MCP server on stdio as key "${caller.name}" (${caller.scopes.join(' ')})`);
