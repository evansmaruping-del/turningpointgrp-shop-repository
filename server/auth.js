import crypto from 'node:crypto';
import { fail, now, sha, token } from './lib.js';

const perms = {
  cashier: ['sale', 'payment', 'customer', 'session', 'job.create', 'job.view', 'waste', 'stock.view'],
  designer: ['job.view', 'job.artwork'],
  operator: ['job.view', 'job.produce', 'readings', 'waste', 'stock.view'],
  manager: ['sale', 'payment', 'customer', 'session', 'job.create', 'job.view', 'job.artwork', 'job.produce', 'readings', 'waste', 'stock.view', 'approve', 'report', 'stock.manage', 'product', 'machine', 'audit', 'exception', 'dashboard', 'history'],
};
perms.owner = [...perms.manager, 'users', 'settings', 'system'];
export const PERMS = perms;
export const can = (u, p) => !!u && perms[u.role].includes(p);

const N = 2 ** 15;
export function hashPassword(p) { const salt = crypto.randomBytes(16); return `s1$${salt.toString('base64')}$${crypto.scryptSync(p, salt, 32, { N, maxmem: 128 * N * 8 * 2 }).toString('base64')}`; }
export function checkPassword(p, h) { const [, s, k] = h.split('$'); const key = Buffer.from(k, 'base64'); return crypto.timingSafeEqual(key, crypto.scryptSync(p, Buffer.from(s, 'base64'), 32, { N, maxmem: 128 * N * 8 * 2 })); }
const DUMMY = hashPassword('not-a-real-password');
export function checkNewPassword(p, u) {
  if (typeof p !== 'string' || p.length < 10 || p.length > 200) fail('Password must be at least 10 characters');
  if (u && p.toLowerCase().includes(u.username.toLowerCase())) fail('Password must not contain the username');
  if (/^(.)\1+$/.test(p) || /^(password|1234567890|tippyprint)/i.test(p)) fail('Password is too easy to guess');
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newTotpSecret = () => [...crypto.randomBytes(32)].map(b => B32[b & 31]).join('');
export function totp(secret, step) {
  let bits = ''; for (const c of secret) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(m).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
export function totpStep(secret, code) { const s = Math.floor(Date.now() / 30000); for (const d of [0, -1, 1]) if (totp(secret, s + d) === String(code || '').trim()) return s + d; return null; }

export function makeAuth(ctx) {
  const { db } = ctx;
  // Checks a username/password (and one-time code when enabled) with lockout. Shared by sign-in and on-the-spot authorisation.
  function verify(username, password, code, ip, purpose) {
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(username || ''));
    if (u?.locked_until && u.locked_until > now()) { ctx.audit(null, 'login.blocked', 'user', u.id, { purpose }, ip); fail('This account is temporarily locked after repeated failed attempts. Try again later or ask the owner.', 429); }
    const ok = checkPassword(String(password || ''), u?.pass_hash || DUMMY);
    if (!u || !ok || !u.active) return bad(u, 'Incorrect username or password', 401);
    if (u.totp_on) {
      if (!code) fail('Enter the 6-digit code from your authenticator app', 401, 'totp');
      const step = totpStep(u.totp_secret, code);
      if (step === null || step <= (u.totp_last || 0)) return bad(u, 'Incorrect authenticator code', 401, 'totp');
      db.prepare('UPDATE users SET totp_last=? WHERE id=?').run(step, u.id);
    }
    db.prepare('UPDATE users SET failed=0, locked_until=NULL WHERE id=?').run(u.id);
    return u;
    function bad(u, msg, st, cd) {
      const max = ctx.set('login_max_attempts');
      if (u) {
        const n = u.failed + 1, lock = n >= max;
        db.prepare('UPDATE users SET failed=?, locked_until=? WHERE id=?').run(lock ? 0 : n, lock ? new Date(Date.now() + ctx.set('login_lock_minutes') * 6e4).toISOString() : null, u.id);
        if (lock) ctx.raise({ type: 'failed_logins', severity: 'high', title: `Account locked: ${u.name}`, detail: `${max} failed attempts from ${ip}`, ref_type: 'user', ref_id: u.id, user_id: u.id });
      }
      ctx.audit(null, 'login.failed', 'user', u?.id ?? null, { username: String(username || '').slice(0, 60), purpose }, ip);
      fail(msg, st, cd);
    }
  }
  function login(body, ip, agent) {
    const u = verify(body.username, body.password, body.code, ip, 'login');
    const t = token(32);
    // One sign-in at a time for till staff: a shared login immediately disconnects the other person.
    if (!['owner', 'manager'].includes(u.role)) {
      const n = db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(u.id).changes;
      if (n) ctx.audit(u, 'login.replaced_session', 'user', u.id, {}, ip);
    }
    db.prepare('INSERT INTO auth_sessions VALUES(?,?,?,?,?,?)').run(sha(t), u.id, now(), now(), ip, String(agent || '').slice(0, 200));
    ctx.audit(u, 'login', 'user', u.id, {}, ip);
    return { token: t, user: u };
  }
  function fromToken(t) {
    if (!t) return null;
    const s = db.prepare('SELECT s.last_seen, s.created_at screated, u.* FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE token_hash=?').get(sha(t));
    if (!s) return null;
    const idle = (Date.now() - Date.parse(s.last_seen)) / 6e4, age = (Date.now() - Date.parse(s.screated)) / 36e5;
    if (!s.active || idle > ctx.set('idle_minutes') || age > 24) { db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(sha(t)); return null; }
    return s;
  }
  const touch = t => db.prepare('UPDATE auth_sessions SET last_seen=? WHERE token_hash=?').run(now(), sha(t));
  const logout = t => t && db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(sha(t));
  const logoutAll = id => db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(id);
  return { verify, login, fromToken, touch, logout, logoutAll };
}
