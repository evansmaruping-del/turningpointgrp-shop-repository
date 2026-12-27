import crypto from 'node:crypto';

export class AppError extends Error { constructor(msg, status = 400, code) { super(msg); this.status = status; this.code = code; } }
export const fail = (msg, status, code) => { throw new AppError(msg, status, code); };
export const now = () => new Date().toISOString();
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit' });
const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', minute: '2-digit', hour12: false });
export const bizDate = (d = new Date()) => dayFmt.format(new Date(d));
export const bizTime = (d = new Date()) => timeFmt.format(new Date(d));
export const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
export const rand = c => (c < 0 ? '-' : '') + 'R ' + (Math.abs(Math.round(c)) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
export const token = (n = 24) => crypto.randomBytes(n).toString('base64url');
export const sha = s => crypto.createHash('sha256').update(s).digest('hex');
export const r3 = n => Math.round(n * 1000) / 1000;

// Input checks: every value from a client passes through one of these.
export const v = {
  cents(x, name, { min = 0, max = 1e10, opt } = {}) { if (opt && (x === null || x === undefined || x === '')) return null; if (!Number.isInteger(x) || x < min || x > max) fail(`${name} is not a valid amount`); return x; },
  num(x, name, { min = 0, max = 1e9, opt } = {}) { if (opt && (x === null || x === undefined || x === '')) return null; if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max) fail(`${name} is not a valid number`); return r3(x); },
  id(x, name, { opt } = {}) { if (opt && (x === null || x === undefined || x === '')) return null; if (!Number.isInteger(x) || x < 1) fail(`${name} is required`); return x; },
  str(x, name, { max = 500, opt, min = 1 } = {}) { if (x === null || x === undefined || x === '') { if (opt) return null; fail(`${name} is required`); } if (typeof x !== 'string') fail(`${name} must be text`); x = x.trim(); if (!opt && x.length < min) fail(`${name} is required${min > 1 ? ` (at least ${min} characters)` : ''}`); if (x.length > max) fail(`${name} is too long`); return x; },
  one(x, list, name) { if (!list.includes(x)) fail(`${name} is not valid`); return x; },
  arr(x, name, max = 200) { if (!Array.isArray(x) || x.length > max) fail(`${name} is not valid`); return x; },
  date(x, name, { opt } = {}) { if (opt && !x) return null; if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(x))) fail(`${name} is not a valid date`); return x; },
};
