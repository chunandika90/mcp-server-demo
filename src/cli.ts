import { parseArgs } from 'node:util';

import { recentAudit } from './audit.js';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createKey, listKeys, revokeKey, SCOPES } from './keys.js';
import { seed } from './seed.js';

const USAGE = `Usage:
  npm run keys -- create --name <name> [--scopes "<scope> ..."] [--quota <units>]
  npm run keys -- list
  npm run keys -- revoke --name <name>
  npm run keys -- usage
  npm run keys -- audit [--limit <n>]
  npm run keys -- seed

Scopes: ${SCOPES.join(', ')} (default: all). Quota default: 500 units per day.`;

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        name: { type: 'string' },
        scopes: { type: 'string', default: SCOPES.join(' ') },
        quota: { type: 'string', default: '500' },
        limit: { type: 'string', default: '20' }
    }
});

const db = openDb(loadConfig().dbPath);

switch (positionals[0]) {
    case 'create': {
        if (!values.name) throw new Error('--name is required');
        const { key } = createKey(db, { name: values.name, scopes: values.scopes, dailyQuota: Number(values.quota) });
        console.log(`Created key "${values.name}". Store it now, it is not shown again:\n${key}`);
        break;
    }
    case 'list':
        console.table(listKeys(db));
        break;
    case 'revoke': {
        if (!values.name) throw new Error('--name is required');
        console.log(revokeKey(db, values.name) ? `Revoked "${values.name}".` : `No active key named "${values.name}".`);
        break;
    }
    case 'usage':
        console.table(
            db
                .prepare(
                    `SELECT k.name, u.day, u.units, k.daily_quota FROM usage u JOIN api_keys k ON k.id = u.key_id
                     ORDER BY u.day DESC, k.name LIMIT 50`
                )
                .all()
        );
        break;
    case 'audit':
        console.table(recentAudit(db, Number(values.limit)));
        break;
    case 'seed':
        console.log(seed(db) ? 'Seeded sample data.' : 'Products already exist; nothing seeded.');
        break;
    default:
        console.log(USAGE);
        process.exitCode = positionals[0] ? 1 : 0;
}
db.close();
