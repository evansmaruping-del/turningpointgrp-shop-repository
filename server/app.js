import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createContext } from './context.js';
import { PERMS, can, checkNewPassword, checkPassword, hashPassword, newTotpSecret, totpStep } from './auth.js';
import { AppError, bizDate, fail, now, r3, rand, sha, token, v } from './lib.js';
import { salesModule } from './sales.js';
import { stockModule } from './stock.js';
import { tradingModule } from './trading.js';
import { approvalsModule } from './approvals.js';
import { FLOW, jobsModule } from './jobs.js';
import { reportsModule } from './reports.js';
import { watchModule } from './watch.js';
import { ocrModule } from './ocr.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COOKIE = 'tp_sid';

function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))) return 'image/png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  return null;
}

export function createApp(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cfg.uploadDir, { recursive: true, mode: 0o700 });
  const ctx = createContext(cfg), { db } = ctx;
  ctx.stock = stockModule(ctx); ctx.sales = salesModule(ctx); ctx.trading = tradingModule(ctx); ctx.jobs = jobsModule(ctx);
  ctx.approvals = approvalsModule(ctx); ctx.reports = reportsModule(ctx); ctx.watch = watchModule(ctx); ctx.ocr = ocrModule(ctx);
  const setupNeeded = () => !db.prepare("SELECT 1 FROM users WHERE role='owner'").get();
  ctx.setupToken = setupNeeded() ? cfg.setupToken || token(12) : null;

  const app = express(); ctx.app = app;
  app.disable('x-powered-by'); app.set('trust proxy', cfg.trustProxy ?? false);
  app.use((q, r, n) => {
    r.set({ 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()' });
    if (cfg.https) r.set('Strict-Transport-Security', 'max-age=31536000');
    n();
  });

  // Simple in-memory rate limiter for sign-in and public pages.
  const hits = new Map(); setInterval(() => hits.clear(), 6e4).unref();
  const limit = (name, max) => (q, r, n) => { const k = name + q.ip, c = (hits.get(k) || 0) + 1; hits.set(k, c); if (c > max * (cfg.rateScale || 1)) return r.status(429).json({ error: 'Too many requests. Wait a minute and try again.' }); n(); };
  const cookie = q => { const m = /(?:^|;\s*)tp_sid=([\w-]+)/.exec(q.headers.cookie || ''); return m ? m[1] : null; };
  const setCookie = (r, t) => r.cookie(COOKIE, t, { httpOnly: true, sameSite: 'strict', secure: !!cfg.https, path: '/', maxAge: 864e5 });

  const api = express.Router();
  api.use((q, r, n) => { r.set('Cache-Control', 'no-store'); if (!['GET', 'HEAD'].includes(q.method) && q.get('x-tippy') !== '1') return r.status(403).json({ error: 'Request blocked' }); n(); }); // cross-site request guard
  api.use('/files', (q, r, n) => n());
  api.use(express.json({ limit: '1mb' }));

  // ---- Public
  api.get('/status', (q, r) => r.json({ setup: setupNeeded(), demo: !!cfg.demo, business: ctx.set('business_name') }));
  api.post('/setup', limit('setup', 10), (q, r) => {
    if (!setupNeeded()) fail('Setup is already complete', 409);
    if (sha(String(q.body.setup_code || '')) !== sha(ctx.setupToken)) { ctx.audit(null, 'setup.failed', null, null, {}, q.ip); fail('The setup code is not correct. It is shown in the server log.', 403); }
    const username = userField(q.body.username); checkNewPassword(q.body.password, { username });
    ctx.tx(() => { const id = db.prepare("INSERT INTO users(branch_id,username,name,role,pass_hash,must_change,created_at) VALUES(1,?,?,'owner',?,0,?)").run(username, v.str(q.body.name, 'Name', { max: 80 }), hashPassword(q.body.password), now()).lastInsertRowid; ctx.audit({ id, username }, 'setup.owner', 'user', id, {}, q.ip); });
    ctx.setupToken = null; r.json({ ok: true });
  });
  api.post('/login', limit('login', 20), (q, r) => { const { token: t, user } = ctx.auth.login(q.body, q.ip, q.get('user-agent')); setCookie(r, t); r.json({ must_change: !!user.must_change }); });
  api.get('/public/receipt/:t', limit('pub', 60), (q, r) => {
    const s = db.prepare('SELECT id FROM sales WHERE verify_token=?').get(q.params.t); if (!s) fail('No receipt matches this code', 404);
    r.json(publicSale(ctx.sales.detail(s.id)));
  });
  api.get('/public/history/:t', limit('pub', 60), (q, r) => {
    const l = db.prepare('SELECT * FROM customer_links WHERE token_hash=? AND expires_at>?').get(sha(q.params.t), now()); if (!l) fail('This link has expired. Ask Tippy Print for a new one.', 404);
    const c = db.prepare('SELECT name FROM customers WHERE id=? AND anonymised_at IS NULL').get(l.customer_id); if (!c) fail('This link has expired.', 404);
    r.json({ ...business(), customer: c.name, sales: db.prepare('SELECT id FROM sales WHERE customer_id=? ORDER BY id DESC LIMIT 100').all(l.customer_id).map(s => publicSale(ctx.sales.detail(s.id))), jobs: db.prepare('SELECT job_no,title,status,due_date FROM jobs WHERE customer_id=? ORDER BY id DESC LIMIT 100').all(l.customer_id) });
  });
  api.post('/public/history-link', limit('link', 5), (q, r) => {
    const e = v.str(q.body.email, 'Email', { max: 120 });
    const c = cfg.smtp && db.prepare('SELECT * FROM customers WHERE email=? COLLATE NOCASE AND anonymised_at IS NULL ORDER BY id DESC').get(e);
    if (c) ctx.queue('email', c.email, 'Your Tippy Print order history', `Hello ${c.name},\n\nView your orders here (the link works for 24 hours):\n${historyLink(c.id, 24)}\n\nIf you did not ask for this, ignore this email.`);
    r.json({ ok: true, message: cfg.smtp ? 'If that email address is on our records, a link is on its way.' : 'Email links are not available yet. Please ask at the counter.' });
  });
  const business = () => ({ business: ctx.set('business_name'), parent: ctx.set('parent_name'), address: ctx.set('address'), phone: ctx.set('phone'), email: ctx.set('email'), reg_no: ctx.set('reg_no'), vat_registered: ctx.set('vat_registered') === true, vat_no: ctx.set('vat_no'), footer: ctx.set('receipt_footer'), demo: !!cfg.demo });
  const publicSale = s => ({ ...business(), sale_no: s.sale_no, offline_no: s.offline_no, date: s.occurred_at, status: s.pay_status, items: s.items.map(i => ({ name: i.name, qty: i.qty, unit: i.unit, unit_cents: i.unit_cents, line_cents: i.line_cents })), subtotal_cents: s.subtotal_cents, discount_cents: s.discount_cents, total_cents: s.total_cents, vat_cents: s.vat_cents, vat_rate: s.vat_rate, paid_cents: s.paid_cents, balance_cents: s.balance_cents, methods: [...new Set(s.payments.map(p => p.method))] });
  const historyLink = (id, hours) => { const t = token(24); db.prepare('INSERT INTO customer_links VALUES(?,?,?,?)').run(sha(t), id, new Date(Date.now() + hours * 36e5).toISOString(), now()); return `${cfg.publicUrl}/h/${t}`; };

  // ---- Signed-in area
  api.use((q, r, n) => {
    const t = cookie(q), u = ctx.auth.fromToken(t);
    if (!u) return r.status(401).json({ error: 'Please sign in', code: 'signin' });
    if (q.get('x-poll') !== '1') ctx.auth.touch(t); // background refreshes do not keep an unattended screen signed in
    q.user = u; q.token = t;
    if (u.must_change && !['/me', '/password', '/logout'].includes(q.path)) return r.status(403).json({ error: 'Set a new password first', code: 'password' });
    n();
  });
  const need = (...ps) => (q, r, n) => { if (ps.some(p => can(q.user, p))) return n(); ctx.audit(q.user, 'access.denied', 'route', null, { path: q.method + ' ' + q.originalUrl.slice(0, 120) }, q.ip); r.status(403).json({ error: 'You do not have access to this' }); };
  const id = q => { const n = Number(q.params.id); if (!Number.isInteger(n) || n < 1) fail('Not found', 404); return n; };
  const userField = x => { x = v.str(x, 'Username', { max: 40, min: 3 }); if (!/^[a-z0-9._-]+$/i.test(x)) fail('Username may only use letters, numbers, dots and dashes'); return x.toLowerCase(); };

  api.get('/me', (q, r) => { const u = q.user, s = ctx.session(u.branch_id); r.json({ id: u.id, name: u.name, username: u.username, role: u.role, perms: PERMS[u.role], must_change: !!u.must_change, totp_on: !!u.totp_on, demo: !!cfg.demo, session: s && { id: s.id, biz_date: s.biz_date }, today: ctx.today(), pending: can(u, 'approve') ? db.prepare("SELECT COUNT(*) n FROM approvals WHERE status='pending' AND branch_id=?").get(u.branch_id).n : 0, alerts: can(u, 'exception') ? db.prepare("SELECT COUNT(*) n FROM exceptions WHERE status='open'").get().n : 0 }); });
  api.post('/logout', (q, r) => { ctx.auth.logout(q.token); ctx.audit(q.user, 'logout', 'user', q.user.id, {}, q.ip); r.clearCookie(COOKIE); r.json({ ok: true }); });
  api.post('/password', limit('login', 20), (q, r) => {
    if (!checkPassword(String(q.body.current || ''), q.user.pass_hash)) { ctx.audit(q.user, 'password.failed', 'user', q.user.id, {}, q.ip); fail('Your current password is not correct', 403); }
    checkNewPassword(q.body.password, q.user); if (q.body.password === q.body.current) fail('Choose a different password');
    db.prepare('UPDATE users SET pass_hash=?, must_change=0 WHERE id=?').run(hashPassword(q.body.password), q.user.id);
    ctx.auth.logoutAll(q.user.id); ctx.audit(q.user, 'password.change', 'user', q.user.id, {}, q.ip);
    const { token: t } = { token: token(32) }; db.prepare('INSERT INTO auth_sessions VALUES(?,?,?,?,?,?)').run(sha(t), q.user.id, now(), now(), q.ip, ''); setCookie(r, t); r.json({ ok: true });
  });
  api.post('/totp/start', async (q, r) => { if (q.user.totp_on) fail('Two-step sign-in is already on'); const s = newTotpSecret(); db.prepare('UPDATE users SET totp_secret=? WHERE id=?').run(s, q.user.id); const url = `otpauth://totp/Tippy%20Print:${encodeURIComponent(q.user.username)}?secret=${s}&issuer=Tippy%20Print`; r.json({ secret: s, qr: await QRCode.toDataURL(url) }); });
  api.post('/totp/confirm', (q, r) => { if (!q.user.totp_secret) fail('Start again'); if (totpStep(q.user.totp_secret, q.body.code) === null) fail('That code is not correct'); db.prepare('UPDATE users SET totp_on=1 WHERE id=?').run(q.user.id); ctx.audit(q.user, 'totp.on', 'user', q.user.id, {}, q.ip); r.json({ ok: true }); });

  api.get('/catalogue', (q, r) => {
    const branch = q.user.branch_id;
    const m = db.prepare('SELECT * FROM machines WHERE branch_id=? AND active=1 ORDER BY id').all(branch);
    r.json({
      categories: db.prepare('SELECT * FROM categories WHERE active=1 ORDER BY sort,id').all(),
      products: db.prepare('SELECT * FROM products WHERE active=1 ORDER BY category_id,id').all().map(p => ({ ...p, tiers: db.prepare('SELECT min_qty,price_cents FROM price_tiers WHERE product_id=? ORDER BY min_qty').all(p.id), counters: db.prepare('SELECT pc.counter_id,pc.units_per_qty,c.name counter,m.name machine FROM product_counters pc JOIN counters c ON c.id=pc.counter_id JOIN machines m ON m.id=c.machine_id WHERE pc.product_id=? AND c.active=1 AND m.active=1 AND m.branch_id=?').all(p.id, branch) })),
      machines: m, counters: ctx.trading.counters(branch).map(({ value_cents, tolerance_pct, tolerance_units, ...c }) => c), flow: FLOW,
      staff: db.prepare('SELECT id,name,role FROM users WHERE active=1 AND branch_id=? ORDER BY name').all(branch),
      rules: { require_photos: ctx.set('require_photos'), card_ref_required: ctx.set('card_ref_required'), discount_max: q.user.role === 'owner' ? 100 : q.user.role === 'manager' ? ctx.set('discount_max_manager') : ctx.set('discount_max_cashier'), vat_registered: ctx.set('vat_registered') === true, bank_details: ctx.set('bank_details') },
      business: business(),
    });
  });

  // Files: raw upload, type checked from the content, stored outside the web root under a random name.
  api.post('/files', need('session', 'readings', 'job.artwork', 'job.create'), express.raw({ type: () => true, limit: '25mb' }), (q, r) => {
    const purpose = v.one(q.query.purpose, ['reading', 'artwork', 'slip'], 'Purpose'), b = q.body;
    if (!Buffer.isBuffer(b) || !b.length) fail('The file is empty');
    const kind = sniff(b); if (purpose !== 'artwork' && !kind) fail('Use a photo (JPG, PNG or WebP) or a PDF');
    const name = v.str(String(q.query.name || 'file').replace(/[^\w .()-]/g, '_').slice(0, 120), 'File name');
    if (purpose === 'artwork' && !kind && !/\.(ai|eps|psd|svg|cdr|tif|tiff|zip|docx?|xlsx?|pptx?|txt|dxf|plt)$/i.test(name)) fail('This file type is not accepted');
    const t = token(24); fs.writeFileSync(path.join(cfg.uploadDir, t), b, { mode: 0o600 });
    r.json({ id: Number(db.prepare('INSERT INTO files(token,name,mime,size,sha256,purpose,user_id,created_at) VALUES(?,?,?,?,?,?,?,?)').run(t, name, kind || 'application/octet-stream', b.length, sha(b), purpose, q.user.id, now()).lastInsertRowid), name });
  });
  api.get('/files/:t', (q, r) => {
    const f = db.prepare('SELECT * FROM files WHERE token=?').get(q.params.t); if (!f) fail('File not found', 404);
    if (f.purpose === 'artwork') { const j = db.prepare('SELECT job_id FROM job_files WHERE file_id=?').get(f.id); if (j) ctx.jobs.detail(q.user, j.job_id); else if (f.user_id !== q.user.id) fail('File not found', 404); }
    else if (f.user_id !== q.user.id && !can(q.user, 'report')) fail('File not found', 404);
    const inline = f.mime.startsWith('image/');
    r.set({ 'Content-Type': f.mime, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${f.name}"`, 'Cache-Control': 'private, max-age=3600' });
    r.sendFile(path.resolve(cfg.uploadDir, f.token), { dotfiles: 'allow' });
  });

  // Sales
  api.get('/sales', need('sale'), (q, r) => r.json(ctx.sales.list(q.user, q.query)));
  api.post('/sales', need('sale'), (q, r) => r.json(ctx.sales.createSale(q.user, q.body, q.ip)));
  api.get('/sales/:id', need('sale'), (q, r) => { const s = ctx.sales.detail(id(q)); ctx.sales.mayView(q.user, s); if (can(q.user, 'audit')) s.audit = db.prepare("SELECT at,username,action,data FROM audit_log WHERE (entity='sale' AND entity_id=?) ORDER BY id").all(s.id); r.json(s); });
  api.post('/sales/:id/pay', need('payment'), (q, r) => r.json(ctx.sales.pay(q.user, id(q), q.body, q.ip)));
  api.post('/sales/:id/email', need('sale'), (q, r) => { const s = ctx.sales.detail(id(q)); ctx.sales.mayView(q.user, s); if (!cfg.smtp) fail('Email is not set up on the server yet. Use WhatsApp or print instead.', 409); const to = v.str(q.body.email, 'Email', { max: 120 }); if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) fail('Email address is not valid'); ctx.queue('email', to, `Receipt ${s.sale_no} from ${ctx.set('business_name')}`, `Thank you for your purchase.\n\nReceipt ${s.sale_no}\nTotal: ${rand(s.total_cents)}\n\nView and verify your receipt:\n${s.verify_url}`); ctx.audit(q.user, 'receipt.email', 'sale', s.id, {}, q.ip); r.json({ ok: true }); });
  api.get('/sales/:id/qr', need('sale'), async (q, r) => { const s = ctx.sales.detail(id(q)); ctx.sales.mayView(q.user, s); r.json({ qr: await QRCode.toDataURL(s.verify_url, { margin: 1, width: 220 }) }); });
  api.get('/payments/unverified', need('report'), (q, r) => r.json(db.prepare("SELECT p.*,s.sale_no,s.id sale_id,u.name user_name,c.name customer_name FROM payments p JOIN sales s ON s.id=p.sale_id JOIN users u ON u.id=p.user_id LEFT JOIN customers c ON c.id=s.customer_id WHERE p.method IN ('eft','online') AND p.amount_cents>0 AND p.verified_at IS NULL AND s.branch_id=? ORDER BY p.id").all(q.user.branch_id)));
  api.post('/payments/:id/verify', need('report'), (q, r) => { ctx.tx(() => ctx.sales.verifyPayment(q.user, id(q), q.ip)); r.json({ ok: true }); });

  // Trading sessions, machine readings, production
  api.get('/session', need('session', 'readings'), (q, r) => { const s = ctx.session(q.user.branch_id), needs = ctx.trading.openingNeeds(q.user.branch_id); r.json({ session: s && { id: s.id, biz_date: s.biz_date, opened_at: s.opened_at, opened_by: ctx.sales.userName(s.opened_by), has_card: !!db.prepare("SELECT 1 FROM payments WHERE session_id=? AND method='card'").get(s.id), counters: db.prepare("SELECT c.id,c.name,c.unit,c.machine_id,m.name machine FROM readings r JOIN counters c ON c.id=r.counter_id JOIN machines m ON m.id=c.machine_id WHERE r.session_id=? AND r.phase='open' AND r.superseded_by IS NULL ORDER BY m.id,c.id").all(s.id) }, counters: needs.counters.map(c => ({ id: c.id, name: c.name, unit: c.unit, machine_id: c.machine_id, machine: c.machine })), carried: needs.carried, pending: s ? db.prepare("SELECT COUNT(*) n FROM approvals WHERE status='pending' AND branch_id=? AND type IN ('expense','production','refund','cancel')").get(q.user.branch_id).n : 0 }); });
  api.post('/session/open', need('session'), (q, r) => r.json(ctx.trading.open(q.user, q.body, q.ip)));
  api.post('/session/close', need('session'), (q, r) => r.json(ctx.trading.close(q.user, q.body, q.ip)));
  api.get('/sessions', need('session'), (q, r) => { const a = can(q.user, 'report'); r.json(db.prepare(`SELECT s.id,s.biz_date,s.status,s.opened_at,s.closed_at,o.name opened_name,c.name closed_name FROM trading_sessions s JOIN users o ON o.id=s.opened_by LEFT JOIN users c ON c.id=s.closed_by WHERE s.branch_id=? ${a ? '' : 'AND s.closed_by=?'} ORDER BY s.id DESC LIMIT 60`).all(...[q.user.branch_id, ...(a ? [] : [q.user.id])]).map(s => { const x = ctx.trading.recon(s.id); return { ...s, revenue: x.revenue, cash_variance: x.cash.variance, card_variance: x.cash.card_variance, machine_flags: x.machines.filter(m => m.flag).length, machine_waiting: x.machines.some(m => m.waiting) }; })); });
  api.get('/sessions/:id', need('session'), (q, r) => r.json(ctx.trading.view(q.user, id(q))));
  api.post('/sessions/:id/approve', need('approve'), (q, r) => { ctx.trading.approve(q.user, id(q), q.body, q.ip); r.json({ ok: true }); });
  api.post('/readings/:id/correct', need('approve'), (q, r) => { ctx.trading.correct(q.user, id(q), q.body, q.ip); r.json({ ok: true }); });
  api.post('/readings/:id/verify', need('approve'), (q, r) => { ctx.tx(() => ctx.trading.verifyReading(q.user, id(q), q.ip)); r.json({ ok: true }); });
  api.post('/production', need('waste', 'job.produce'), (q, r) => r.json(ctx.trading.logProduction(q.user, q.body, q.ip)));
  api.get('/production', need('waste', 'job.produce'), (q, r) => { const s = ctx.session(q.user.branch_id); r.json(!s ? [] : db.prepare(`SELECT p.*,u.name user_name,c.name counter,c.unit,m.name machine,j.job_no FROM production_logs p JOIN users u ON u.id=p.user_id JOIN counters c ON c.id=p.counter_id JOIN machines m ON m.id=c.machine_id LEFT JOIN jobs j ON j.id=p.job_id WHERE p.session_id=? ${can(q.user, 'report') ? '' : 'AND p.user_id=' + q.user.id} ORDER BY p.id DESC`).all(s.id)); });
  api.post('/drawer', need('sale'), (q, r) => { ctx.trading.drawer(q.user, q.body, q.ip); r.json({ ok: true }); });

  // Approvals. A manager can also authorise at the till by entering their own credentials; the signed-in user stays the requester.
  api.get('/approvals', (q, r) => r.json(ctx.approvals.list(q.user, q.query.status)));
  api.post('/approvals', (q, r) => r.json(ctx.approvals.create(q.user, q.body, q.ip)));
  api.get('/approvals/:id', (q, r) => { const a = ctx.approvals.get(id(q)); if (!a || (a.requested_by !== q.user.id && !can(q.user, 'approve'))) fail('Request not found', 404); r.json({ id: a.id, status: a.status, decision_note: a.decision_note }); });
  api.post('/approvals/:id/decide', limit('login', 60), (q, r) => { let by = q.user; if (q.body.username) { by = ctx.auth.verify(q.body.username, q.body.password, q.body.code, q.ip, 'authorise'); if (by.must_change) fail('This account must set a new password first', 403); } const a = ctx.approvals.decide(by, id(q), q.body, q.ip); r.json({ id: a.id, status: a.status }); });

  // Customers
  api.get('/customers', need('customer'), (q, r) => { const l = `%${String(q.query.q || '').slice(0, 60)}%`; r.json(db.prepare("SELECT c.id,c.name,c.company,c.phone,c.email,c.credit_limit_cents,COALESCE((SELECT SUM(b.balance_cents) FROM sales s JOIN sale_balance b ON b.sale_id=s.id WHERE s.customer_id=c.id),0) owing FROM customers c WHERE anonymised_at IS NULL AND (name LIKE ? OR company LIKE ? OR phone LIKE ? OR email LIKE ?) ORDER BY name LIMIT 100").all(l, l, l, l)); });
  api.post('/customers', need('customer'), (q, r) => r.json(ctx.tx(() => saveCustomer(q, null))));
  api.put('/customers/:id', need('customer'), (q, r) => r.json(ctx.tx(() => saveCustomer(q, id(q)))));
  function saveCustomer(q, cid) {
    const b = q.body, before = cid ? db.prepare('SELECT * FROM customers WHERE id=? AND anonymised_at IS NULL').get(cid) || fail('Customer not found', 404) : null;
    const f = { name: v.str(b.name, 'Name', { max: 100 }), company: v.str(b.company, 'Company', { opt: true, max: 100 }), phone: v.str(b.phone, 'Phone', { opt: true, max: 30 }), email: v.str(b.email, 'Email', { opt: true, max: 120 }), vat_no: v.str(b.vat_no, 'VAT number', { opt: true, max: 20 }), credit: v.cents(b.credit_limit_cents ?? before?.credit_limit_cents ?? 0, 'Credit limit') };
    if (f.credit !== (before?.credit_limit_cents ?? 0) && !can(q.user, 'approve')) fail('Only a manager or the owner can set a credit limit', 403);
    if (!before && b.consent !== true) fail('Confirm that the customer agreed to their details being stored (POPIA)');
    if (cid) db.prepare('UPDATE customers SET name=@name,company=@company,phone=@phone,email=@email,vat_no=@vat_no,credit_limit_cents=@credit WHERE id=@cid').run({ ...f, cid });
    else cid = Number(db.prepare('INSERT INTO customers(name,company,phone,email,vat_no,credit_limit_cents,consent_at,consent_by,created_at,created_by) VALUES(@name,@company,@phone,@email,@vat_no,@credit,@t,@u,@t,@u)').run({ ...f, t: now(), u: q.user.id }).lastInsertRowid);
    // Names of changed fields only: personal details are kept out of the permanent audit trail so that POPIA deletion stays possible.
    ctx.audit(q.user, before ? 'customer.edit' : 'customer.create', 'customer', cid, { changed: before ? ['name', 'company', 'phone', 'email', 'vat_no'].filter(k => before[k] !== f[k]) : undefined, credit_limit: before?.credit_limit_cents !== f.credit ? [before?.credit_limit_cents ?? 0, f.credit] : undefined }, q.ip);
    return { id: cid, name: f.name };
  }
  api.get('/customers/:id', need('customer'), (q, r) => { const c = db.prepare('SELECT * FROM customers WHERE id=?').get(id(q)); if (!c) fail('Customer not found', 404); c.owing = ctx.sales.customerOwing(c.id); c.sales = db.prepare('SELECT s.id,s.sale_no,s.biz_date,s.total_cents,s.status,b.balance_cents,b.paid_cents,b.refunded_cents FROM sales s JOIN sale_balance b ON b.sale_id=s.id WHERE customer_id=? ORDER BY s.id DESC LIMIT 50').all(c.id).map(s => ({ ...s, pay_status: ctx.sales.payStatus(s) })); c.jobs = ctx.jobs.list(q.user, { status: 'all', customer_id: c.id }); r.json(c); });
  api.post('/customers/:id/link', need('customer'), (q, r) => { const c = db.prepare('SELECT id FROM customers WHERE id=? AND anonymised_at IS NULL').get(id(q)); if (!c) fail('Customer not found', 404); ctx.audit(q.user, 'customer.link', 'customer', c.id, {}, q.ip); r.json({ url: historyLink(c.id, 720) }); });
  api.post('/customers/:id/anonymise', need('settings'), (q, r) => { ctx.tx(() => { const c = id(q); if (ctx.sales.customerOwing(c) > 0) fail('This customer still owes money. Settle the balance first.'); db.prepare("UPDATE customers SET name='Removed customer '||id,company=NULL,phone=NULL,email=NULL,vat_no=NULL,anonymised_at=? WHERE id=?").run(now(), c); db.prepare('DELETE FROM customer_links WHERE customer_id=?').run(c); ctx.audit(q.user, 'customer.anonymise', 'customer', c, {}, q.ip); }); r.json({ ok: true }); });

  // Jobs
  api.get('/jobs', need('job.view'), (q, r) => r.json(ctx.jobs.list(q.user, q.query)));
  api.post('/jobs', need('job.create'), (q, r) => r.json(ctx.jobs.create(q.user, q.body, q.ip)));
  api.get('/jobs/:id', need('job.view'), (q, r) => { const j = ctx.jobs.detail(q.user, id(q)); r.json(j); });
  api.put('/jobs/:id', need('job.create'), (q, r) => r.json(ctx.jobs.update(q.user, id(q), q.body, q.ip)));
  api.post('/jobs/:id/move', need('job.view'), (q, r) => r.json(ctx.jobs.move(q.user, id(q), q.body, q.ip)));
  api.post('/jobs/:id/files', need('job.artwork', 'job.create'), (q, r) => { ctx.tx(() => ctx.jobs.attach(q.user, id(q), q.body.file_id, q.ip)); r.json({ ok: true }); });
  api.get('/jobs/:id/qr', need('job.view'), async (q, r) => { const j = ctx.jobs.detail(q.user, id(q)); r.json({ qr: await QRCode.toDataURL(`${cfg.publicUrl}/#/scan/${j.token}`, { margin: 1, width: 260 }) }); });
  api.post('/scan', need('job.view'), (q, r) => r.json(ctx.jobs.scan(q.user, v.str(q.body.code, 'Code', { max: 200 }).split('/').pop())));

  // Stock
  api.get('/stock', need('stock.view'), (q, r) => r.json({ items: db.prepare('SELECT i.*,s.name supplier FROM stock_items i LEFT JOIN suppliers s ON s.id=i.supplier_id WHERE i.active=1 ORDER BY i.category,i.name').all().map(i => { if (!can(q.user, 'stock.manage')) delete i.cost_cents; return i; }), suppliers: can(q.user, 'stock.manage') ? db.prepare('SELECT * FROM suppliers WHERE active=1 ORDER BY name').all() : [] }));
  api.get('/stock/:id/moves', need('stock.manage'), (q, r) => r.json(db.prepare('SELECT m.*,u.name user_name,s.sale_no,j.job_no FROM stock_moves m JOIN users u ON u.id=m.user_id LEFT JOIN sales s ON s.id=m.sale_id LEFT JOIN jobs j ON j.id=m.job_id WHERE stock_id=? ORDER BY m.id DESC LIMIT 200').all(id(q))));
  api.post('/stock/receive', need('stock.manage'), (q, r) => { ctx.stock.receive(q.user, q.body, q.ip); r.json({ ok: true }); });
  api.post('/stock/waste', need('waste'), (q, r) => { ctx.stock.waste(q.user, q.body, q.ip); r.json({ ok: true }); });
  // Generic editor for reference data: whitelisted columns, always audited with before and after values.
  const REF = {
    stock: ['stock_items', 'stock.manage', b => ({ name: v.str(b.name, 'Name', { max: 100 }), category: v.str(b.category, 'Category', { max: 60 }), unit: v.str(b.unit, 'Unit', { max: 20 }), reorder_level: v.num(b.reorder_level ?? 0, 'Reorder level'), supplier_id: v.id(b.supplier_id, 'Supplier', { opt: true }), active: b.active === false ? 0 : 1 })],
    suppliers: ['suppliers', 'stock.manage', b => ({ name: v.str(b.name, 'Name', { max: 100 }), contact: v.str(b.contact, 'Contact', { opt: true }), phone: v.str(b.phone, 'Phone', { opt: true }), email: v.str(b.email, 'Email', { opt: true }), notes: v.str(b.notes, 'Notes', { opt: true }), active: b.active === false ? 0 : 1 })],
    categories: ['categories', 'product', b => ({ name: v.str(b.name, 'Name', { max: 60 }), sort: v.num(b.sort ?? 0, 'Order'), active: b.active === false ? 0 : 1 })],
    products: ['products', 'product', b => ({ category_id: v.id(b.category_id, 'Category'), name: v.str(b.name, 'Name', { max: 100 }), unit: v.one(b.unit, ['page', 'item', 'metre', 'sqm', 'sheet', 'design', 'job'], 'Unit'), price_cents: v.cents(b.price_cents, 'Price', { opt: true }), open_price: b.open_price ? 1 : 0, quick: b.quick ? 1 : 0, barcode: v.str(b.barcode, 'Barcode', { opt: true, max: 60 }), active: b.active === false ? 0 : 1 })],
    machines: ['machines', 'machine', b => ({ name: v.str(b.name, 'Name', { max: 80 }), type: v.str(b.type, 'Type', { max: 60 }), make_model: v.str(b.make_model, 'Make and model', { opt: true }), serial_no: v.str(b.serial_no, 'Serial number', { opt: true }), active: b.active === false ? 0 : 1 })],
    counters: ['counters', 'machine', b => ({ name: v.str(b.name, 'Name', { max: 60 }), unit: v.one(b.unit, ['page', 'metre', 'sqm', 'sheet', 'print'], 'Unit'), tolerance_pct: v.num(b.tolerance_pct, 'Tolerance %', { opt: true, max: 100 }), tolerance_units: v.num(b.tolerance_units, 'Tolerance units', { opt: true }), value_cents: v.cents(b.value_cents, 'Value per unit', { opt: true }), active: b.active === false ? 0 : 1 })],
  };
  api.post('/ref/:kind', (q, r) => r.json(ctx.tx(() => saveRef(q, null))));
  api.put('/ref/:kind/:id', (q, r) => r.json(ctx.tx(() => saveRef(q, id(q)))));
  function saveRef(q, rid) {
    const def = Object.hasOwn(REF, q.params.kind) && REF[q.params.kind]; if (!def) fail('Not found', 404);
    const [table, perm, map] = def; if (!can(q.user, perm)) fail('You do not have access to this', 403);
    const f = map(q.body), before = rid ? db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(rid) || fail('Not found', 404) : null;
    if (!rid && table === 'machines') f.branch_id = q.user.branch_id;
    if (!rid && table === 'counters') f.machine_id = v.id(q.body.machine_id, 'Machine');
    // Changing the tolerance or switching off a counter could hide missing prints, so only the owner may do it.
    if (table === 'counters' && before && q.user.role !== 'owner' && (before.tolerance_pct !== f.tolerance_pct || before.tolerance_units !== f.tolerance_units || before.active !== f.active)) fail('Only the owner can change tolerances or switch off a counter', 403);
    if (table === 'counters' && !before && q.user.role !== 'owner' && (f.tolerance_pct !== null || f.tolerance_units !== null)) fail('Only the owner can set tolerances', 403);
    if (table === 'machines' && before && before.active !== f.active && q.user.role !== 'owner') fail('Only the owner can switch a machine on or off', 403);
    if (table === 'stock_items' && before && before.active && !f.active && before.qty !== 0) fail('This item still has stock. Adjust it to zero first.');
    if (rid) db.prepare(`UPDATE ${table} SET ${Object.keys(f).map(k => `${k}=@${k}`)} WHERE id=@id`).run({ ...f, id: rid });
    else rid = Number(db.prepare(`INSERT INTO ${table}(${Object.keys(f)}) VALUES(${Object.keys(f).map(k => '@' + k)})`).run(f).lastInsertRowid);
    const diff = {}; for (const k of Object.keys(f)) if (!before || before[k] !== f[k]) diff[k] = before ? [before[k], f[k]] : f[k];
    if (table === 'products') {
      const old = links(rid); if (q.body.tiers || q.body.counters || q.body.stock) {
        db.prepare('DELETE FROM price_tiers WHERE product_id=?').run(rid); for (const t of v.arr(q.body.tiers || [], 'Quantity prices', 10)) db.prepare('INSERT OR REPLACE INTO price_tiers VALUES(?,?,?)').run(rid, v.num(t.min_qty, 'Quantity', { min: 0.001 }), v.cents(t.price_cents, 'Quantity price'));
        const on = v.arr(q.body.counters || [], 'Machines', 30).map(c => ({ ...db.prepare('SELECT unit,machine_id FROM counters WHERE id=?').get(v.id(c.counter_id, 'Machine')), n: Number(c.units_per_qty) }));
        if (on.some(c => c.unit !== on[0].unit || c.n !== on[0].n) || new Set(on.map(c => c.machine_id)).size < on.length) fail('Machines that share a product are checked together, so list each machine once, counting in the same unit and the same amount per item. Otherwise make a separate product for each machine.');
        db.prepare('DELETE FROM product_counters WHERE product_id=?').run(rid); for (const c of v.arr(q.body.counters || [], 'Machines', 30)) db.prepare('INSERT OR REPLACE INTO product_counters VALUES(?,?,?)').run(rid, v.id(c.counter_id, 'Machine'), v.num(c.units_per_qty, 'Counts per unit', { min: 0.001 }));
        db.prepare('DELETE FROM stock_rules WHERE product_id=?').run(rid); for (const s of v.arr(q.body.stock || [], 'Materials', 30)) db.prepare('INSERT OR REPLACE INTO stock_rules VALUES(?,?,?)').run(rid, v.id(s.stock_id, 'Material'), v.num(s.qty_per_unit, 'Quantity used', { min: 0.0001 }));
        const nw = links(rid); if (JSON.stringify(old) !== JSON.stringify(nw)) diff.rules = [old, nw];
      }
      if (before && (diff.price_cents || diff.rules) && q.user.role !== 'owner') ctx.raise({ type: 'price_change', severity: 'warning', branch_id: q.user.branch_id, title: `Price or rules changed: ${f.name}`, detail: `${diff.price_cents ? `${before.price_cents === null ? 'not set' : rand(before.price_cents)} → ${f.price_cents === null ? 'not set' : rand(f.price_cents)}. ` : ''}Changed by ${q.user.name}.`, ref_type: 'product', ref_id: rid, user_id: q.user.id });
    }
    if (Object.keys(diff).length) ctx.audit(q.user, `${q.params.kind}.${before ? 'edit' : 'create'}`, table, rid, diff, q.ip);
    return { id: rid };
  }
  const links = p => ({ tiers: db.prepare('SELECT min_qty,price_cents FROM price_tiers WHERE product_id=? ORDER BY 1').all(p), counters: db.prepare('SELECT counter_id,units_per_qty FROM product_counters WHERE product_id=? ORDER BY 1').all(p), stock: db.prepare('SELECT stock_id,qty_per_unit FROM stock_rules WHERE product_id=? ORDER BY 1').all(p) });
  api.get('/admin/products', need('product'), (q, r) => r.json(db.prepare('SELECT p.*,c.name category FROM products p JOIN categories c ON c.id=p.category_id ORDER BY p.active DESC,c.sort,p.id').all().map(p => ({ ...p, ...links(p.id) }))));
  api.get('/admin/machines', need('machine'), (q, r) => r.json(db.prepare('SELECT * FROM machines WHERE branch_id=? ORDER BY active DESC,id').all(q.user.branch_id).map(m => ({ ...m, counters: db.prepare('SELECT * FROM counters WHERE machine_id=? ORDER BY id').all(m.id) }))));

  // Management
  const scope = q => q.user.role === 'owner' ? (q.query.branch ? Number(q.query.branch) : null) : q.user.branch_id;
  api.get('/dashboard', need('dashboard'), (q, r) => r.json({ ...ctx.reports.dashboard(scope(q), q.query.day ? v.date(q.query.day, 'Day') : ctx.today()), setup: can(q.user, 'settings') ? checklist() : [] }));
  const checklist = () => { const n = s => db.prepare(s).get().n; return [
    [ctx.set('vat_registered') === null, 'Say whether Tippy Print is registered for VAT', '#/settings'], [n('SELECT COUNT(*) n FROM products WHERE active=1 AND price_cents IS NULL AND open_price=0') > 0, `Set prices (${n('SELECT COUNT(*) n FROM products WHERE active=1 AND price_cents IS NULL AND open_price=0')} products have none)`, '#/products'],
    [!n('SELECT COUNT(*) n FROM counters WHERE active=1'), 'Register your printing machines and their counters', '#/machines'], [n('SELECT COUNT(*) n FROM counters WHERE active=1') > 0 && !n('SELECT COUNT(*) n FROM product_counters'), 'Link products to the machines that print them', '#/products'], [n('SELECT COUNT(*) n FROM users WHERE active=1') < 2, 'Create a login for each employee', '#/users'], [!ctx.set('open_time') || !ctx.set('close_time'), 'Set opening and closing times', '#/settings'], [!db.prepare("SELECT 1 FROM users WHERE role='owner' AND totp_on=1").get(), 'Turn on two-step sign-in for the owner account', '#/account'], [!ctx.set('notify_email') || !cfg.smtp, 'Set up email alerts', '#/settings']].filter(x => x[0]).map(([, text, link]) => ({ text, link })); };
  api.get('/reports', need('report'), (q, r) => r.json(ctx.reports.list));
  api.get('/reports/:key', need('report'), (q, r) => {
    if (q.params.key === 'audit' && !can(q.user, 'audit')) fail('No access', 403);
    const rep = ctx.reports.build(q.params.key, scope(q), q.query.from, q.query.to), f = `tippy-print-${rep.key}-${rep.from}-${rep.to}`;
    if (q.query.format) ctx.audit(q.user, 'report.export', 'report', null, { report: rep.key, from: rep.from, to: rep.to, format: q.query.format }, q.ip);
    if (q.query.format === 'xlsx') return r.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${f}.xlsx"` }).send(ctx.reports.toXlsx(rep));
    if (q.query.format === 'pdf') { r.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${f}.pdf"` }); return ctx.reports.toPdf(rep).pipe(r); }
    r.json({ ...rep, truncated: rep.rows.length > 500, count: rep.rows.length, rows: rep.rows.slice(0, 500) });
  });
  api.get('/exceptions', need('exception'), (q, r) => r.json(db.prepare(`SELECT e.*,u.name user_name,x.name resolved_name FROM exceptions e LEFT JOIN users u ON u.id=e.user_id LEFT JOIN users x ON x.id=e.resolved_by ${q.query.status === 'all' ? '' : "WHERE e.status<>'resolved'"} ORDER BY e.id DESC LIMIT 300`).all()));
  api.post('/exceptions/:id', need('exception'), (q, r) => { ctx.tx(() => {
    const e = db.prepare('SELECT * FROM exceptions WHERE id=?').get(id(q)); if (!e) fail('Not found', 404); if (e.status === 'resolved') fail('Already resolved');
    if (e.user_id === q.user.id && q.user.role !== 'owner') ctx.block('This alert concerns your own actions, so someone else must review it', () => ctx.audit(q.user, 'exception.self_blocked', 'exception', e.id, {}, q.ip));
    const st = v.one(q.body.status, ['investigating', 'resolved'], 'Status'), note = v.str(q.body.resolution, 'What you found', { opt: st !== 'resolved', min: 3, max: 1000 });
    db.prepare('UPDATE exceptions SET status=?,resolution=COALESCE(?,resolution),resolved_by=?,resolved_at=? WHERE id=?').run(st, note, q.user.id, now(), e.id); ctx.audit(q.user, 'exception.' + st, 'exception', e.id, { title: e.title, note }, q.ip); }); r.json({ ok: true }); });
  api.get('/audit', need('audit'), (q, r) => { const l = `%${String(q.query.q || '').slice(0, 60)}%`, before = Number(q.query.before) || 1e15; r.json(db.prepare("SELECT id,at,username,action,entity,entity_id,data,ip FROM audit_log WHERE id<? AND (action LIKE ? OR username LIKE ? OR data LIKE ? OR COALESCE(entity,'')||' '||COALESCE(entity_id,'') LIKE ?) ORDER BY id DESC LIMIT 100").all(before, l, l, l, l)); });
  api.get('/audit/verify', need('system'), (q, r) => r.json(ctx.verifyAudit()));
  api.get('/settings', need('settings'), (q, r) => r.json({ settings: ctx.allSettings(), channels: { email: !!cfg.smtp, whatsapp: !!cfg.whatsapp }, outbox: db.prepare("SELECT channel,status,error,created_at,subject FROM outbox WHERE status<>'sent' ORDER BY id DESC LIMIT 10").all() }));
  api.put('/settings', need('settings'), (q, r) => { ctx.tx(() => ctx.saveSettings(q.body, q.user, q.ip)); r.json({ ok: true }); });
  api.post('/backup', need('system'), async (q, r) => { const f = await ctx.watch.backup(true); ctx.audit(q.user, 'backup.manual', null, null, { file: path.basename(f) }, q.ip); r.json({ file: path.basename(f) }); });
  api.get('/users', need('users'), (q, r) => r.json(db.prepare('SELECT id,username,name,role,active,must_change,totp_on,locked_until,created_at,(SELECT MAX(last_seen) FROM auth_sessions a WHERE a.user_id=users.id) last_seen FROM users ORDER BY active DESC,name').all()));
  api.post('/users', need('users'), (q, r) => { const b = q.body, u = userField(b.username); checkNewPassword(b.password, { username: u }); const uid = ctx.tx(() => { if (db.prepare('SELECT 1 FROM users WHERE username=?').get(u)) fail('That username is taken'); const i = db.prepare('INSERT INTO users(branch_id,username,name,role,pass_hash,created_at) VALUES(?,?,?,?,?,?)').run(q.user.branch_id, u, v.str(b.name, 'Name', { max: 80 }), v.one(b.role, Object.keys(PERMS), 'Role'), hashPassword(b.password), now()).lastInsertRowid; ctx.audit(q.user, 'user.create', 'user', i, { username: u, role: b.role }, q.ip); return i; }); r.json({ id: Number(uid) }); });
  api.put('/users/:id', need('users'), (q, r) => { const b = q.body, uid = id(q); if (b.password) checkNewPassword(b.password); ctx.tx(() => {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(uid); if (!u) fail('Not found', 404);
    const role = v.one(b.role, Object.keys(PERMS), 'Role'), active = b.active ? 1 : 0;
    if (u.role === 'owner' && (role !== 'owner' || !active) && db.prepare("SELECT COUNT(*) n FROM users WHERE role='owner' AND active=1").get().n < 2) fail('At least one active owner is needed');
    db.prepare('UPDATE users SET name=?,role=?,active=?,locked_until=NULL,failed=0 WHERE id=?').run(v.str(b.name, 'Name', { max: 80 }), role, active, uid);
    if (b.password) db.prepare('UPDATE users SET pass_hash=?,must_change=1 WHERE id=?').run(hashPassword(b.password), uid);
    if (b.reset_totp) db.prepare('UPDATE users SET totp_on=0,totp_secret=NULL WHERE id=?').run(uid);
    if (b.password || !active || role !== u.role || b.reset_totp) ctx.auth.logoutAll(uid);
    ctx.audit(q.user, 'user.edit', 'user', uid, { username: u.username, role: [u.role, role], active: [u.active, active], password_reset: !!b.password, totp_reset: !!b.reset_totp }, q.ip); }); r.json({ ok: true }); });

  api.use((q, r) => r.status(404).json({ error: 'Not found' }));
  app.use('/api', api);
  app.get(['/r/:t', '/h/:t', '/my-orders'], (q, r) => r.sendFile(path.join(PUBLIC, 'public.html')));
  app.use(express.static(PUBLIC, { setHeaders: (r, f) => r.set('Cache-Control', 'no-cache') }));
  app.use((q, r) => r.status(404).type('text').send('Not found'));
  app.use((e, q, r, n) => {
    if (r.headersSent) return n(e);
    if (e instanceof AppError) return r.status(e.status).json({ error: e.message, code: e.code });
    if (e.type === 'entity.too.large') return r.status(413).json({ error: 'The file is too large (25 MB maximum)' });
    if (e.type?.startsWith('entity') || e.type === 'encoding.unsupported' || e instanceof URIError) return r.status(400).json({ error: 'The request could not be read' });
    if (e.code === 'SQLITE_CONSTRAINT_TRIGGER') return r.status(409).json({ error: e.message.replace(/^\w+: /, '').replace(/^./, c => c.toUpperCase()) });
    if (e.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return r.status(400).json({ error: 'A linked record was not found' });
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') return r.status(409).json({ error: 'That already exists' });
    console.error(now(), q.method, q.path, e); r.status(500).json({ error: 'Something went wrong on the server. Nothing was saved.' });
  });
  return ctx;
}
