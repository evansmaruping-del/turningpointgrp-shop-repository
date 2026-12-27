// Emergency use on the server: node scripts/reset-password.js <username>
import crypto from 'node:crypto';
import { createContext } from '../server/context.js';
import { hashPassword } from '../server/auth.js';
import { loadConfig } from '../server/config.js';
const ctx = createContext(loadConfig()), u = ctx.db.prepare('SELECT * FROM users WHERE username=?').get(process.argv[2] || '');
if (!u) { console.error('Usage: node scripts/reset-password.js <username>'); process.exit(1); }
const p = crypto.randomBytes(9).toString('base64url');
ctx.db.prepare('UPDATE users SET pass_hash=?,must_change=1,failed=0,locked_until=NULL,totp_on=0,totp_secret=NULL WHERE id=?').run(hashPassword(p), u.id); ctx.auth.logoutAll(u.id);
ctx.audit(null, 'password.reset_on_server', 'user', u.id, { username: u.username }); console.log(`Temporary password for ${u.username}: ${p}\nTwo-step sign-in was switched off. Set it up again after signing in.`);
