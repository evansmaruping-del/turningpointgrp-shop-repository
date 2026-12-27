import { createContext } from '../server/context.js';
import { loadConfig } from '../server/config.js';
const r = createContext(loadConfig()).verifyAudit(); console.log(r.ok ? `Audit trail intact: ${r.checked} entries` : `AUDIT TRAIL BROKEN at entry ${r.broken_at}`); process.exit(r.ok ? 0 : 1);
