import type { DB } from './db.js';

export interface AuditEntry {
    keyId?: number;
    event: 'tool_call' | 'auth_failed' | 'rate_limited';
    tool?: string;
    args?: unknown;
    outcome: 'ok' | 'error' | 'quota_exceeded' | 'denied';
    cost?: number;
    durationMs?: number;
    detail?: string;
}

const MAX_ARGS_CHARS = 2000;

export function writeAudit(db: DB, entry: AuditEntry): number {
    let args: string | null = null;
    if (entry.args !== undefined) {
        args = JSON.stringify(entry.args);
        if (args.length > MAX_ARGS_CHARS) args = `${args.slice(0, MAX_ARGS_CHARS)}…(truncated)`;
    }
    const info = db
        .prepare(
            `INSERT INTO audit_log (ts, key_id, event, tool, args, outcome, cost, duration_ms, detail)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
            new Date().toISOString(),
            entry.keyId ?? null,
            entry.event,
            entry.tool ?? null,
            args,
            entry.outcome,
            entry.cost ?? 0,
            entry.durationMs === undefined ? null : Math.round(entry.durationMs),
            entry.detail ?? null
        );
    return Number(info.lastInsertRowid);
}

export function recentAudit(db: DB, limit: number) {
    return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
}
