function int(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
    }
    return value;
}

function list(name: string, fallback: string[]): string[] {
    const raw = process.env[name];
    if (!raw) return fallback;
    return raw
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

export interface Config {
    dbPath: string;
    host: string;
    port: number;
    allowedHosts: string[];
    keyRequestsPerMinute: number;
    ipRequestsPerMinute: number;
    trustProxy: boolean;
}

export function loadConfig(): Config {
    return {
        dbPath: process.env.MCP_DB_PATH ?? 'data/demo.db',
        host: process.env.MCP_HOST ?? '127.0.0.1',
        port: int('MCP_PORT', 3000),
        allowedHosts: list('MCP_ALLOWED_HOSTS', ['localhost', '127.0.0.1', '[::1]']),
        keyRequestsPerMinute: int('MCP_KEY_RPM', 60),
        ipRequestsPerMinute: int('MCP_IP_RPM', 120),
        trustProxy: process.env.MCP_TRUST_PROXY === '1'
    };
}
