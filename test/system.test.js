import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { hashPassword, totp } from '../server/auth.js';
import { compare } from '../server/ocr.js';
import { openDb } from '../server/db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tippy-')), PW = 'Correct-Horse-9';
let ctx, srv, base, db; const S = {};
class Client {
  async req(method, p, body, h = {}) { const r = await fetch(base + '/api' + p, { method, headers: { 'x-tippy': '1', ...(this.cookie ? { cookie: this.cookie } : {}), ...(body && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}), ...h }, body: Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined }); const c = r.headers.get('set-cookie'); if (c?.startsWith('tp_sid=')) { this.cookie = c.split(';')[0]; this.rawCookie = c; } const t = r.headers.get('content-type') || ''; return { s: r.status, b: t.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), h: r.headers }; }
  get(p) { return this.req('GET', p); } post(p, b = {}) { return this.req('POST', p, b); } put(p, b) { return this.req('PUT', p, b); }
  async ok(m, p, b) { const r = await this.req(m, p, b); assert.equal(r.s, 200, `${m} ${p}: ${JSON.stringify(r.b)}`); return r.b; }
}
const png = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.from('test' + n)]);
let k = 0; const ref = () => `test-ref-${++k}`;
const photo = async c => (await c.req('POST', '/files?purpose=reading&name=a.png', png(ref()))).b.id;
const reads = async (c, m) => Promise.all(Object.entries(m).map(async ([id, value]) => ({ counter_id: Number(id), value, photo_id: await photo(c) })));
const P = n => db.prepare('SELECT id FROM products WHERE name=?').get(n).id;
const bal = id => db.prepare('SELECT * FROM sale_balance WHERE sale_id=?').get(id);

before(async () => {
  ctx = createApp({ dataDir: dir, dbFile: path.join(dir, 't.db'), uploadDir: path.join(dir, 'up'), backupDir: path.join(dir, 'bk'), publicUrl: 'http://shop.test', setupToken: 'setup-code', ocr: false, rateScale: 50 }); db = ctx.db;
  await new Promise(r => { srv = ctx.app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('first-time setup needs the code and works once', async () => {
  const c = S.owner = new Client(), b = { name: 'Owner', username: 'owner', password: PW };
  assert.equal((await c.post('/setup', { ...b, setup_code: 'wrong' })).s, 403);
  await c.ok('POST', '/setup', { ...b, setup_code: 'setup-code' });
  assert.equal((await c.post('/setup', { ...b, username: 'evil', setup_code: 'setup-code' })).s, 409);
  await c.ok('POST', '/login', { username: 'owner', password: PW });
  assert.match(c.rawCookie, /HttpOnly/i); assert.match(c.rawCookie, /SameSite=Strict/i);
});
test('employees get their own logins and must set their own password', async () => {
  for (const [u, role] of [['mgr', 'manager'], ['cash1', 'cashier'], ['cash2', 'cashier'], ['des', 'designer'], ['oper', 'operator']]) {
    S[u + '_id'] = (await S.owner.ok('POST', '/users', { name: u.toUpperCase(), username: u, role, password: 'Temporary-pass-1' })).id;
    const c = S[u] = new Client(); assert.equal((await c.ok('POST', '/login', { username: u, password: 'Temporary-pass-1' })).must_change, true);
    assert.equal((await c.get('/catalogue')).s, 403); await c.ok('POST', '/password', { current: 'Temporary-pass-1', password: PW }); await c.ok('GET', '/catalogue');
  }
  assert.equal((await S.owner.post('/users', { name: 'x', username: 'weak', role: 'cashier', password: 'short' })).s, 400);
  const second = new Client(); await second.ok('POST', '/login', { username: 'cash1', password: PW });
  assert.equal((await S.cash1.get('/me')).s, 401, 'a second sign-in ends the first'); S.cash1 = second;
});
test('roles are enforced on the server', async () => {
  for (const [who, m, p, b] of [['cash1', 'GET', '/dashboard'], ['cash1', 'GET', '/audit'], ['cash1', 'GET', '/settings'], ['cash1', 'GET', '/reports/sales?from=2026-01-01&to=2026-01-02'], ['cash1', 'POST', '/ref/products', { name: 'x' }], ['des', 'GET', '/sales'], ['des', 'GET', '/customers'], ['oper', 'POST', '/sales', {}], ['mgr', 'GET', '/users'], ['mgr', 'PUT', '/settings', { vat_rate: 1 }], ['mgr', 'POST', '/backup', {}]]) assert.equal((await S[who].req(m, p, b)).s, 403, `${who} ${p}`);
  assert.equal((await new Client().get('/sales')).s, 401);
  assert.ok(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='access.denied'").get().n >= 8);
});
test('cross-site requests are refused', async () => { const r = await fetch(base + '/api/logout', { method: 'POST', headers: { cookie: S.owner.cookie } }); assert.equal(r.status, 403); });

test('products cannot be sold until priced, or before the shop is opened', async () => {
  const c = S.cash1, body = { client_ref: ref(), items: [{ product_id: P('Black & white copy A4'), qty: 1 }], payments: [{ method: 'cash', amount_cents: 200 }] };
  assert.equal((await c.post('/sales', body)).b.code, 'closed');
  const price = async (n, cents, x = {}) => { const p = db.prepare('SELECT * FROM products WHERE name=?').get(n); await S.owner.ok('PUT', '/ref/products/' + p.id, { ...p, price_cents: cents, quick: !!p.quick, open_price: false, active: true, tiers: [], counters: [], stock: [], ...x }); };
  const m = (await S.owner.ok('POST', '/ref/machines', { name: 'Copier', type: 'Black-and-white printer' })).id; S.machine = m;
  S.bw = (await S.owner.ok('POST', '/ref/counters', { machine_id: m, name: 'Total', unit: 'page', tolerance_units: 2, tolerance_pct: 0 })).id;
  const m2 = (await S.owner.ok('POST', '/ref/machines', { name: 'DTF', type: 'DTF printer' })).id; S.dtfm = m2; S.dtf = (await S.owner.ok('POST', '/ref/counters', { machine_id: m2, name: 'Metres', unit: 'metre', tolerance_units: 0.2 })).id;
  S.paper = (await S.owner.ok('POST', '/ref/stock', { name: 'A4 paper', category: 'Paper', unit: 'sheet', reorder_level: 400 })).id;
  await S.owner.ok('POST', '/stock/receive', { stock_id: S.paper, qty: 500, cost_cents: 14.5, reference: 'INV1' });
  await price('Black & white copy A4', 200, { counters: [{ counter_id: S.bw, units_per_qty: 1 }], stock: [{ stock_id: S.paper, qty_per_unit: 1 }], tiers: [{ min_qty: 50, price_cents: 150 }] });
  await price('Black & white copy A3', 400, { counters: [{ counter_id: S.bw, units_per_qty: 2 }] }); await price('DTF print', 18000, { counters: [{ counter_id: S.dtf, units_per_qty: 1 }] }); await price('Lamination A4', 2000);
});
test('opening needs every reading and a photo', async () => {
  await S.owner.ok('PUT', '/settings', { require_photos: true });
  const c = S.cash1, r = await reads(c, { [S.bw]: 1000, [S.dtf]: 50.5 }); assert.ok((await c.ok('GET', '/session')).counters.every(x => x.machine_id), 'photos are shared by machine');
  assert.equal((await c.post('/session/open', { float_cents: 50000, readings: [r[0]] })).s, 400);
  assert.equal((await c.post('/session/open', { float_cents: 50000, readings: r.map(({ photo_id, ...x }) => x) })).s, 400);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM trading_sessions').get().n, 0, 'a failed opening leaves nothing behind');
  S.sess = (await c.ok('POST', '/session/open', { float_cents: 50000, readings: r })).id;
  assert.equal((await c.post('/session/open', { float_cents: 1, readings: r })).s, 400);
  assert.equal((await c.post('/sales', { client_ref: ref(), items: [{ product_id: P('Colour copy A4'), qty: 1 }], payments: [] })).s, 400, 'unpriced product');
});
test('sales: server prices, quantity prices, mixed payment, no duplicates', async () => {
  await S.owner.ok('PUT', '/settings', { card_ref_required: true });
  const c = S.cash1, bw = P('Black & white copy A4'), r = ref();
  const b = { client_ref: r, items: [{ product_id: bw, qty: 10 }], payments: [{ method: 'cash', amount_cents: 2000, tendered_cents: 5000 }] };
  const s = await c.ok('POST', '/sales', b); assert.equal(s.total_cents, 2000); assert.equal(s.pay_status, 'paid'); S.sale1 = s;
  assert.equal((await c.ok('POST', '/sales', b)).duplicate, true); assert.equal(db.prepare('SELECT COUNT(*) n FROM sales').get().n, 1);
  const both = await Promise.all([1, 2, 3].map(() => c.post('/sales', { ...b, client_ref: 'same-ref-parallel' }))); assert.equal(new Set(both.map(x => x.b.id)).size, 1);
  const t = await c.ok('POST', '/sales', { client_ref: ref(), items: [{ product_id: bw, qty: 60 }], payments: [{ method: 'cash', amount_cents: 4000 }, { method: 'card', amount_cents: 5000, reference: 'YOCO1' }] }); assert.equal(t.total_cents, 9000);
  assert.equal((await c.post('/sales', { ...b, client_ref: ref(), payments: [{ method: 'cash', amount_cents: 1999 }] })).s, 400, 'short payment');
  assert.equal((await c.post('/sales', { ...b, client_ref: ref(), payments: [{ method: 'card', amount_cents: 2000 }] })).s, 400, 'card without reference');
  for (const q of [0, -5, 1.5, '3', null, 1e12]) assert.equal((await c.post('/sales', { ...b, client_ref: ref(), items: [{ product_id: bw, qty: q }] })).s, 400, `quantity ${q}`);
  assert.equal((await c.post('/sales', { ...b, client_ref: ref(), payments: [{ method: 'cash', amount_cents: -2000 }, { method: 'cash', amount_cents: 4000 }] })).s, 400);
  assert.equal(db.prepare('SELECT qty FROM stock_items WHERE id=?').get(S.paper).qty, 500 - 80);
});
test('discounts and price changes need approval, which is single-use and tied to the cart', async () => {
  const c = S.cash1, items = [{ product_id: P('Lamination A4'), qty: 5 }], pay = n => [{ method: 'cash', amount_cents: n }];
  assert.equal((await c.post('/sales', { client_ref: ref(), items, discount_cents: 1000, payments: pay(9000) })).b.code, 'approval');
  assert.equal((await c.post('/sales', { client_ref: ref(), items: [{ ...items[0], unit_cents: 1 }], payments: pay(5) })).b.code, 'approval');
  assert.ok(db.prepare("SELECT 1 FROM exceptions WHERE type='unauthorised_discount'").get(), 'attempt is flagged although the sale was refused');
  const a = await c.ok('POST', '/approvals', { type: 'discount', items, discount_cents: 1000, reason: 'Bulk customer' });
  assert.equal((await c.post(`/approvals/${a.id}/decide`, { approve: true })).s, 403, 'cashier cannot approve');
  assert.equal((await c.post(`/approvals/${a.id}/decide`, { approve: true, username: 'cash2', password: PW })).s, 403, 'nor with another cashier');
  assert.equal((await c.post(`/approvals/${a.id}/decide`, { approve: true, username: 'mgr', password: 'wrong' })).s, 401);
  await c.ok('POST', `/approvals/${a.id}/decide`, { approve: true, username: 'mgr', password: PW });
  assert.equal((await c.post('/sales', { client_ref: ref(), items, discount_cents: 5000, approval_id: a.id, payments: pay(5000) })).b.code, 'approval', 'approval does not stretch');
  await c.ok('POST', '/sales', { client_ref: ref(), items, discount_cents: 1000, approval_id: a.id, payments: pay(9000) });
  assert.equal((await c.post('/sales', { client_ref: ref(), items, discount_cents: 1000, approval_id: a.id, payments: pay(9000) })).b.code, 'approval', 'used once');
  assert.equal((await S.mgr.post('/sales', { client_ref: ref(), items, discount_cents: 100, payments: pay(9900) })).b.code, 'approval', 'manager over own limit');
  const m = await S.mgr.ok('POST', '/approvals', { type: 'discount', items, discount_cents: 100, reason: 'Friend of mine' }); assert.equal((await S.mgr.post(`/approvals/${m.id}/decide`, { approve: true })).s, 403, 'no self-approval');
  await S.owner.ok('POST', `/approvals/${m.id}/decide`, { approve: false });
});
test('refund and cancellation only through approval; originals stay', async () => {
  const c = S.cash1, s = await c.ok('POST', '/sales', { client_ref: ref(), items: [{ product_id: P('Lamination A4'), qty: 2 }], payments: [{ method: 'cash', amount_cents: 4000 }] });
  assert.equal((await c.post('/approvals', { type: 'refund', sale_id: s.id, amount_cents: 4001, method: 'cash', reason: 'too much' })).s, 400);
  const a = await c.ok('POST', '/approvals', { type: 'refund', sale_id: s.id, amount_cents: 1000, method: 'cash', reason: 'Bubble in laminate' });
  assert.equal(bal(s.id).refunded_cents, 0); await S.mgr.ok('POST', `/approvals/${a.id}/decide`, { approve: true });
  assert.deepEqual([bal(s.id).refunded_cents, bal(s.id).paid_cents, bal(s.id).balance_cents], [1000, 3000, 0]);
  assert.equal((await S.mgr.post(`/approvals/${a.id}/decide`, { approve: true })).s, 400, 'cannot be applied twice');
  const x = await c.ok('POST', '/sales', { client_ref: ref(), items: [{ product_id: P('Black & white copy A4'), qty: 4 }], payments: [{ method: 'cash', amount_cents: 800 }] });
  const d = await c.ok('POST', '/approvals', { type: 'cancel', sale_id: x.id, reason: 'Wrong document' }); await S.owner.ok('POST', `/approvals/${d.id}/decide`, { approve: true });
  const y = await c.ok('GET', '/sales/' + x.id); assert.equal(y.status, 'cancelled'); assert.equal(y.total_cents, 800); assert.equal(y.paid_cents, 0); assert.equal(y.payments.length, 2);
  assert.ok(db.prepare("SELECT 1 FROM exceptions WHERE type='cancel_requested'").get());
});
test('the database itself refuses deletes and edits', () => {
  for (const q of ['DELETE FROM sales', 'DELETE FROM payments', 'DELETE FROM sale_items', 'DELETE FROM audit_log', 'DELETE FROM readings', 'DELETE FROM trading_sessions', 'UPDATE sales SET total_cents=1', 'UPDATE payments SET amount_cents=1', "UPDATE payments SET method='cash'", 'UPDATE sale_items SET qty=1', "UPDATE audit_log SET data='x'", 'UPDATE readings SET value=1', 'UPDATE trading_sessions SET float_cents=1', 'UPDATE refunds SET amount_cents=1', "UPDATE sales SET status='completed' WHERE status='cancelled'"]) assert.throws(() => db.exec(q), /cannot|locked|final/, q);
});
test('a cashier only sees their own recent transactions', async () => {
  assert.equal((await S.cash2.get('/sales/' + S.sale1.id)).s, 403); assert.equal((await S.cash2.ok('GET', '/sales')).length, 0); assert.ok((await S.cash1.ok('GET', '/sales')).length > 3); assert.equal((await S.cash1.get('/sessions/' + S.sess)).s, 403, 'expected cash hidden before closing');
});
test('customer accounts respect the credit limit and POPIA consent', async () => {
  const c = S.cash1; assert.equal((await c.post('/customers', { name: 'Thabo' })).s, 400);
  assert.equal((await c.post('/customers', { name: 'Thabo', consent: true, credit_limit_cents: 100000 })).s, 403);
  S.cust = (await S.mgr.ok('POST', '/customers', { name: 'Account Customer', phone: '0820000000', email: 'a@example.com', consent: true, credit_limit_cents: 5000 })).id;
  const items = [{ product_id: P('Lamination A4'), qty: 2 }]; const s = await c.ok('POST', '/sales', { client_ref: ref(), items, customer_id: S.cust, on_account: true, payments: [] }); assert.equal(s.pay_status, 'unpaid');
  assert.equal((await c.post('/sales', { client_ref: ref(), items, customer_id: S.cust, on_account: true, payments: [] })).s, 409);
  assert.equal((await c.post(`/sales/${s.id}/pay`, { method: 'cash', amount_cents: 4001 })).s, 400);
  assert.equal((await c.ok('POST', `/sales/${s.id}/pay`, { method: 'eft', reference: 'ABC', amount_cents: 4000 })).pay_status, 'paid');
  const p = (await S.mgr.ok('GET', '/payments/unverified'))[0]; await S.mgr.ok('POST', `/payments/${p.id}/verify`);
});
test('job card runs the full workflow with deposit, scan and release controls', async () => {
  const c = S.cash1, j = await c.ok('POST', '/jobs', { customer_id: S.cust, title: 'Shirts', assigned_to: S.des_id, machine_id: S.dtfm, items: [{ product_id: P('DTF print'), qty: 2 }] });
  const go = (who, to, x = {}) => S[who].post(`/jobs/${j.id}/move`, { to, ...x });
  assert.equal((await go('cash1', 'in_production')).s, 400, 'no skipping'); await go('cash1', 'quotation'); assert.equal((await go('cash1', 'awaiting_deposit')).s, 200);
  assert.equal((await go('cash1', 'artwork')).b.code, 'deposit'); const J = await c.ok('GET', '/jobs/' + j.id); assert.equal(J.balance_cents, 36000);
  await c.ok('POST', `/sales/${J.sale_id}/pay`, { method: 'cash', amount_cents: 18000 }); assert.equal(db.prepare("SELECT kind FROM payments WHERE sale_id=?").get(J.sale_id).kind, 'deposit');
  assert.equal((await go('cash1', 'artwork')).s, 200);
  const D = await S.des.ok('GET', '/jobs/' + j.id); assert.equal(D.total_cents, undefined, 'designer sees no prices'); assert.equal(D.items[0].unit_cents, undefined);
  const f = (await S.des.req('POST', '/files?purpose=artwork&name=logo.png', png('art'))).b; await S.des.ok('POST', `/jobs/${j.id}/files`, { file_id: f.id }); await go('des', 'customer_approval');
  assert.equal((await go('des', 'ready_for_production')).s, 400); assert.equal((await go('des', 'ready_for_production', { customer_approved: true })).s, 200); assert.equal((await go('des', 'in_production', { card_token: j.token })).s, 403);
  assert.equal((await go('oper', 'in_production')).s, 400, 'card must be scanned'); assert.equal((await S.oper.ok('POST', '/scan', { code: 'http://shop.test/#/scan/' + j.token })).id, j.id); assert.equal((await go('oper', 'in_production', { card_token: j.token })).s, 200);
  await S.oper.ok('POST', '/production', { kind: 'job', job_id: j.id, counter_id: S.dtf, units: 2 }); await go('oper', 'quality_control'); await go('oper', 'ready_for_collection');
  assert.equal((await go('cash1', 'collected')).b.code, 'unpaid'); await c.ok('POST', `/sales/${J.sale_id}/pay`, { method: 'cash', amount_cents: 18000 }); assert.equal((await go('cash1', 'collected')).s, 200); assert.equal((await go('cash1', 'completed')).s, 200);
  const other = await c.ok('POST', '/jobs', { customer_id: S.cust, title: 'Private' }); assert.equal((await S.des.get('/jobs/' + other.id)).s, 403, 'designer sees assigned jobs only');
});
test('offline sale: recorded once, flagged when prices differ, original seller kept', async () => {
  const b = { client_ref: ref(), offline: true, offline_no: 'OFF-1', occurred_at: new Date(Date.now() - 6e5).toISOString(), session_id: S.sess, offline_user_id: S.cash1_id, items: [{ product_id: P('Lamination A4'), qty: 1, unit_cents: 1500 }], payments: [{ method: 'cash', amount_cents: 1500 }] };
  const s = await S.cash2.ok('POST', '/sales', b); assert.equal(s.user_name, 'CASH1'); assert.equal((await S.cash2.ok('POST', '/sales', b)).duplicate, true);
  for (const t of ['offline_price', 'offline_late']) assert.ok(db.prepare('SELECT 1 FROM exceptions WHERE type=?').get(t), t);
});
test('closing reconciles cash, card and machine counters', async () => {
  const c = S.cash1;
  const pl = await S.oper.ok('POST', '/production', { kind: 'test', counter_id: S.bw, units: 6, reason: 'Morning test' }); assert.equal(pl.status, 'pending');
  const e = await c.ok('POST', '/approvals', { type: 'expense', kind: 'expense', amount_cents: 5000, reason: 'Milk and cleaning' }); await S.mgr.ok('POST', `/approvals/${e.id}/decide`, { approve: true });
  const pa = db.prepare("SELECT id FROM approvals WHERE type='production' AND status='pending'").get().id; await S.mgr.ok('POST', `/approvals/${pa}/decide`, { approve: true });
  // Billable: 10 + 10 (parallel) + 60 = 80. The cancelled 4 and 20 unrecorded pages remain unexplained: 1000 + 80 + 6 + 24.
  const live = await S.mgr.ok('GET', '/sessions/' + S.sess), exp = live.cash.expected;
  assert.equal(exp, 50000 + 2000 + 2000 + 4000 + 9000 + 3000 + 36000 + 1500 - 5000);
  const close = { session_id: S.sess, counted_cents: exp - 2000, card_batch_cents: 5000, banked_cents: exp - 52000, declared: true, readings: await reads(c, { [S.bw]: 1110, [S.dtf]: 52.5 }) };
  assert.equal((await c.post('/session/close', { ...close, declared: false })).s, 400); assert.equal((await c.post('/session/close', { ...close, card_batch_cents: null })).s, 400);
  await c.ok('POST', '/session/close', close); const r = await c.ok('GET', '/sessions/' + S.sess), m = r.machines.find(x => x.counter_id === S.bw), d = r.machines.find(x => x.counter_id === S.dtf);
  assert.equal(r.cash.variance, -2000); assert.equal(r.cash.card_variance, 0);
  assert.deepEqual([m.usage, m.billable, m.nonbillable, m.cancelled, m.unaccounted, m.flag], [110, 80, 6, 4, 24, true]); assert.equal(m.pct, 21.818); assert.equal(m.value_cents, Math.round(24 * 13000 / 80));
  assert.deepEqual([d.usage, d.billable, d.unaccounted, d.flag], [2, 2, 0, false]);
  for (const t of ['cash_variance', 'machine_variance']) assert.ok(db.prepare('SELECT 1 FROM exceptions WHERE type=?').get(t), t);
  assert.equal((await c.post('/session/close', close)).s, 409); assert.equal((await c.post('/sales', { client_ref: ref(), items: [{ product_id: P('Lamination A4'), qty: 1 }], payments: [{ method: 'cash', amount_cents: 2000 }] })).b.code, 'closed');
});
test('corrections keep the original; approved reports are locked for everyone', async () => {
  const id = db.prepare("SELECT id FROM readings WHERE counter_id=? AND phase='close'").get(S.bw).id;
  assert.equal((await S.cash1.post(`/readings/${id}/correct`, { value: 1086, note: 'misread' })).s, 403); await S.mgr.ok('POST', `/readings/${id}/correct`, { value: 1109, note: 'Misread last digit' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM readings WHERE counter_id=?').get(S.bw).n, 3); assert.equal((await S.mgr.ok('GET', '/sessions/' + S.sess)).machines.find(x => x.counter_id === S.bw).unaccounted, 23);
  assert.equal((await S.cash1.post(`/sessions/${S.sess}/approve`, { note: 'ok' })).s, 403); assert.equal((await S.mgr.post(`/sessions/${S.sess}/approve`, {})).s, 400, 'differences need a note');
  await S.mgr.ok('POST', `/sessions/${S.sess}/approve`, { note: 'Discussed with staff' });
  const id2 = db.prepare("SELECT id FROM readings WHERE counter_id=? AND phase='close' AND superseded_by IS NULL").get(S.bw).id; assert.equal((await S.owner.post(`/readings/${id2}/correct`, { value: 1, note: 'tamper' })).s, 400);
  assert.throws(() => db.exec(`UPDATE trading_sessions SET approve_note='x' WHERE id=${S.sess}`), /locked/);
});
test('next opening catches after-hours printing, a wrong float and a reused photo', async () => {
  await S.owner.ok('PUT', '/settings', { carry_readings: false }); // the shop reads its machines at opening too
  const c = S.cash1, r = await reads(c, { [S.bw]: 1129, [S.dtf]: 52.5 });
  const old = png('test-ref-1'), dup = fs.readFileSync(path.join(dir, 'up', db.prepare('SELECT f.token FROM readings r JOIN files f ON f.id=r.photo_id ORDER BY r.id').get().token)); r[1].photo_id = (await c.req('POST', '/files?purpose=reading&name=b.png', dup)).b.id;
  S.sess2 = (await c.ok('POST', '/session/open', { float_cents: 45000, readings: r })).id;
  for (const t of ['afterhours_usage', 'float_mismatch', 'photo_reused']) assert.ok(db.prepare('SELECT 1 FROM exceptions WHERE type=?').get(t), t);
  const x = await c.ok('POST', '/approvals', { type: 'cancel', sale_id: S.sale1.id, reason: 'Customer returned' }); await S.owner.ok('POST', `/approvals/${x.id}/decide`, { approve: true });
  assert.equal(db.prepare('SELECT status FROM sales WHERE id=?').get(S.sale1.id).status, 'completed', 'approved day is untouched'); assert.equal(bal(S.sale1.id).balance_cents, 0); assert.equal((await S.mgr.ok('GET', '/sessions/' + S.sess2)).refunds, 2000);
});
test('stocktake and stock adjustments need approval', async () => {
  const q = () => db.prepare('SELECT qty FROM stock_items WHERE id=?').get(S.paper).qty, b = q(), a = await S.mgr.ok('POST', '/approvals', { type: 'stock', kind: 'stocktake', reason: 'Month end', lines: [{ stock_id: S.paper, counted: b - 30 }] }); assert.equal(q(), b);
  assert.equal((await S.mgr.post(`/approvals/${a.id}/decide`, { approve: true })).s, 403); await S.owner.ok('POST', `/approvals/${a.id}/decide`, { approve: true }); assert.equal(q(), b - 30);
});
test('uploads: type is checked from content and access is restricted', async () => {
  assert.equal((await S.cash1.req('POST', '/files?purpose=reading&name=x.png', Buffer.from('<script>alert(1)</script>'))).s, 400); assert.equal((await S.des.req('POST', '/files?purpose=artwork&name=x.html', Buffer.from('<script>'))).s, 400);
  const f = db.prepare("SELECT f.token FROM files f WHERE purpose='reading' LIMIT 1").get().token; assert.equal((await S.oper.get('/files/' + f)).s, 404); assert.equal((await S.mgr.get('/files/' + f)).s, 200); assert.equal((await S.mgr.get('/files/..%2f..%2ft.db')).s, 404);
});
test('public receipt check shows no personal details; order history needs a private link', async () => {
  const p = new Client(), s = db.prepare('SELECT * FROM sales WHERE customer_id=?').get(S.cust), r = await p.ok('GET', '/public/receipt/' + s.verify_token); assert.equal(r.sale_no, s.sale_no); assert.doesNotMatch(JSON.stringify(r), /Account Customer|0820000000|a@example|CASH1/);
  assert.equal((await p.get('/public/receipt/' + s.sale_no)).s, 404); assert.equal((await p.get('/public/history/guess')).s, 404);
  const u = (await S.cash1.ok('POST', `/customers/${S.cust}/link`)).url; assert.ok((await p.ok('GET', '/public/history/' + u.split('/').pop())).sales.length > 0);
});
test('reports open on screen and as PDF and Excel', async () => {
  const t = ctx.today(); for (const { key } of await S.mgr.ok('GET', '/reports')) { await S.mgr.ok('GET', `/reports/${key}?from=${t}&to=${t}`); const pdf = await S.mgr.get(`/reports/${key}?from=${t}&to=${t}&format=pdf`), x = await S.mgr.get(`/reports/${key}?from=${t}&to=${t}&format=xlsx`); assert.equal(pdf.b.subarray(0, 5).toString(), '%PDF-', key); assert.equal(x.b.subarray(0, 2).toString(), 'PK', key); }
  const r = await S.mgr.ok('GET', `/reports/sales?from=${t}&to=${t}`), d = await S.owner.ok('GET', '/dashboard'); assert.equal(r.totals[5], d.periods.day.revenue); assert.equal(r.totals[7], d.methods.cash);
  const emp = await S.mgr.ok('GET', `/reports/employees?from=${t}&to=${t}`); assert.equal(emp.rows.reduce((a, x) => a + x[3], 0), d.periods.day.revenue, 'employee revenue adds up to the total');
});
test('time-based alerts fire once', () => {
  const o = db.prepare('SELECT * FROM users WHERE id=1').get(); ctx.saveSettings({ open_time: '00:00', close_time: '00:01', grace_minutes: 0 }, o); const n = () => db.prepare("SELECT COUNT(*) n FROM exceptions WHERE type='closing_missing'").get().n; const late = new Date(Date.parse(ctx.today() + 'T21:00:00Z')); ctx.watch.check(late); ctx.watch.check(late); assert.equal(n(), 1);
});
test('VAT appears only when registered', async () => {
  const sell = () => S.cash1.ok('POST', '/sales', { client_ref: ref(), items: [{ product_id: P('Lamination A4'), qty: 1 }], payments: [{ method: 'cash', amount_cents: 2000 }] }); assert.equal((await sell()).vat_cents, 0); await S.owner.ok('PUT', '/settings', { vat_registered: true }); assert.equal((await sell()).vat_cents, 261);
});
test('repeated wrong passwords lock the account; two-step sign-in works and codes cannot be replayed', async () => {
  const c = new Client(); for (let i = 0; i < 5; i++) assert.equal((await c.post('/login', { username: 'cash2', password: 'nope' + i })).s, 401); assert.equal((await c.post('/login', { username: 'cash2', password: PW })).s, 429); assert.ok(db.prepare("SELECT 1 FROM exceptions WHERE type='failed_logins'").get());
  const { secret } = await S.mgr.ok('POST', '/totp/start'), code = () => totp(secret, Math.floor(Date.now() / 30000)); await S.mgr.ok('POST', '/totp/confirm', { code: code() }); const m = new Client(); assert.equal((await m.post('/login', { username: 'mgr', password: PW })).b.code, 'totp'); const x = code(); await m.ok('POST', '/login', { username: 'mgr', password: PW, code: x }); assert.equal((await new Client().post('/login', { username: 'mgr', password: PW, code: x })).s, 401);
});
test('removing an employee ends their access; the last owner cannot be removed', async () => { await S.owner.ok('PUT', '/users/' + S.des_id, { name: 'DES', role: 'designer', active: false }); assert.equal((await S.des.get('/me')).s, 401); assert.equal((await S.owner.put('/users/1', { name: 'Owner', role: 'cashier', active: true })).s, 400); });
test('POPIA removal erases details but keeps the sales', async () => {
  const c = (await S.mgr.ok('POST', '/customers', { name: 'Erase Me', phone: '0831112222', consent: true })).id; assert.equal((await S.mgr.post(`/customers/${c}/anonymise`)).s, 403); await S.owner.ok('POST', `/customers/${c}/anonymise`); assert.equal(db.prepare('SELECT phone FROM customers WHERE id=?').get(c).phone, null); assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE data LIKE '%Erase Me%' OR data LIKE '%0831112222%'").get().n, 0);
});
test('"From" prices have a minimum, and cashiers need approval for quoted prices', async () => {
  const cat = db.prepare("SELECT id FROM categories WHERE name='Other'").get().id, add = (name, price_cents) => S.owner.ok('POST', '/ref/products', { category_id: cat, name, unit: 'item', price_cents, open_price: true, active: true });
  const from = (await add('Test from', 3500)).id, quote = (await add('Test quote', null)).id;
  const sell = (who, id, cents, x = {}) => S[who].post('/sales', { client_ref: ref(), items: [{ product_id: id, qty: 1, unit_cents: cents }], payments: [{ method: 'cash', amount_cents: cents }], ...x });
  assert.equal((await sell('cash1', from, 3500)).s, 200); assert.equal((await sell('cash1', from, 5000)).s, 200); assert.equal((await sell('cash1', from, 3400)).b.code, 'approval');
  assert.equal((await sell('cash1', quote, 100)).b.code, 'approval'); assert.equal((await sell('mgr', quote, 90000)).s, 200);
  const a = await S.cash1.ok('POST', '/approvals', { type: 'discount', items: [{ product_id: quote, qty: 1, unit_cents: 20000 }], discount_cents: 0, reason: 'Quoted by phone' }); assert.match(a.summary, /quoted R/); await S.mgr.ok('POST', `/approvals/${a.id}/decide`, { approve: true });
  assert.equal((await sell('cash1', quote, 19000, { approval_id: a.id })).s, 403); assert.equal((await sell('cash1', quote, 20000, { approval_id: a.id })).s, 200);
});
test('audit trail: intact, and tampering is detected; backup can be restored', async () => {
  const v = await S.owner.ok('GET', '/audit/verify'); assert.equal(v.ok, true); assert.ok(v.checked > 80);
  const { file } = await S.owner.ok('POST', '/backup'), b = new Database(path.join(dir, 'bk', file)); assert.equal(b.pragma('integrity_check', { simple: true }), 'ok'); assert.equal(b.prepare('SELECT COUNT(*) n FROM sales').get().n, db.prepare('SELECT COUNT(*) n FROM sales').get().n); b.close();
  db.exec("DROP TRIGGER fz_audit_log; UPDATE audit_log SET username='someone' WHERE id=20;"); assert.deepEqual([ctx.verifyAudit().ok, ctx.verifyAudit().broken_at], [false, 20]);
});
test('photo text comparison', () => { assert.equal(compare('TOTAL 184 212', 184212), 'match'); assert.equal(compare('Total: 184,212 pages', 184212), 'match'); assert.equal(compare('Total 999', 184212), 'no match'); assert.equal(compare('blurry', 1), 'unreadable'); });

test('the shop machines are set up once, and one photo may cover one machine only', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-shop-')), f = path.join(d, 't.db'); let x = openDb(f, true); x.close(); x = openDb(f, true);
  assert.deepEqual(x.prepare('SELECT make_model m FROM machines ORDER BY id').all().map(x => x.m), ['HP LaserJet MFP E72535', 'HP LaserJet MFP M631', 'HP inkjet (model to be confirmed)', ...Array(4).fill('AM.CO.ZA, XP600 heads')]);
  assert.equal(x.prepare('SELECT COUNT(*) n FROM products WHERE price_cents IS NOT NULL').get().n, 182);
  const q = n => x.prepare('SELECT price_cents c, open_price o, active a, (SELECT COUNT(*) FROM product_counters WHERE product_id=p.id) m FROM products p WHERE name=?').get(n);
  for (const [n, want] of Object.entries({ 'Black & white copy A4': [500, 0, 1, 2], 'ID copy, front and back – black & white': [700, 0, 1, 2], 'Document scanning': [1500, 0, 1, 2], 'Document binding': [3500, 1, 1, 0], 'DTF A3': [10000, 0, 1, 1], 'Lamination A4': [3000, 0, 1, 0], 'Colour print A4': [1000, 0, 1, 1], 'Vehicle branding and wrapping': [null, 1, 1, 0], 'Black & white print A3': [null, 0, 1, 1] })) assert.deepEqual(Object.values(q(n)), want, n);
  assert.equal(x.prepare('SELECT COUNT(*) n FROM (SELECT 1 FROM products WHERE active=1 GROUP BY lower(name) HAVING COUNT(*)>1)').get().n, 0, 'no product twice');
  assert.equal(x.prepare("SELECT t.price_cents c FROM price_tiers t JOIN products p ON p.id=t.product_id WHERE p.name='Round Neck' AND min_qty=10").get().c, 26000);
  assert.equal(x.prepare('SELECT COUNT(*) n FROM counters').get().n, 13); assert.equal(x.prepare('SELECT COUNT(*) n FROM product_counters ').get().n, 24); x.close();
  const ctx = createApp({ dataDir: d, dbFile: f, uploadDir: path.join(d, 'u'), backupDir: path.join(d, 'b'), publicUrl: 'http://x', ocr: false, shopMachines: true, auditKey: 'k' }), db2 = ctx.db;
  const u = { id: Number(db2.prepare("INSERT INTO users(branch_id,username,name,role,pass_hash,created_at) VALUES(1,'o','O','owner','x','2026')").run().lastInsertRowid), branch_id: 1, role: 'owner', name: 'O' };
  const file = n => Number(db2.prepare("INSERT INTO files(token,name,mime,size,sha256,purpose,user_id,created_at) VALUES(?,?,'image/jpeg',1,?,'reading',?,'2026')").run('t' + n, 'p', 'h' + n, u.id).lastInsertRowid), a = file(1), b = file(2);
  const cs = ctx.trading.counters(1), reused = () => db2.prepare("SELECT COUNT(*) n FROM exceptions WHERE type='photo_reused'").get().n;
  ctx.trading.open(u, { float_cents: 0, readings: cs.map(c => ({ counter_id: c.id, value: 100, photo_id: c.machine.includes('E72535') ? a : c.machine.includes('M631') ? b : file(100 + c.id) })) }); assert.equal(reused(), 0);
  const s = ctx.session(1).id; ctx.trading.close(u, { session_id: s, counted_cents: 0, count_detail: {}, banked_cents: 0, declared: true, readings: cs.map(c => ({ counter_id: c.id, value: 100, photo_id: a })) }); assert.equal(reused(), 13);
  ctx.db.close();
});

test('the second backup copy holds the database and photos, and a missing drive is reported', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-copy-')); ctx.cfg.backupCopyDir = d;
  const f = await ctx.watch.mirror(true), x = new Database(f, { readonly: true }); assert.equal(x.pragma('integrity_check', { simple: true }), 'ok'); x.close();
  assert.deepEqual(fs.readdirSync(path.join(d, 'uploads')).sort(), fs.readdirSync(ctx.cfg.uploadDir).sort()); assert.equal(await ctx.watch.mirror(), null, 'only once an hour');
  fs.writeFileSync(path.join(d, 'file'), ''); ctx.cfg.backupCopyDir = path.join(d, 'file', 'gone'); await assert.rejects(ctx.watch.mirror(true)); ctx.cfg.backupCopyDir = null;
});

test('no machine is chosen: machines that do the same work are checked together', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pool-')), ctx = createApp({ dataDir: d, dbFile: path.join(d, 't.db'), uploadDir: path.join(d, 'u'), backupDir: path.join(d, 'b'), publicUrl: 'http://x', ocr: false, shopMachines: true, auditKey: 'k' }), x = ctx.db;
  const u = { id: Number(x.prepare("INSERT INTO users(branch_id,username,name,role,pass_hash,created_at) VALUES(1,'pool','Pool','owner','x','2026-01-01')").run().lastInsertRowid), branch_id: 1, role: 'owner', name: 'Pool' }; ctx.saveSettings({ require_photos: false }, u);
  const cs = ctx.trading.counters(1), cid = (m, n) => cs.find(c => c.machine.includes(m) && c.name === n).id, pid = n => x.prepare('SELECT id FROM products WHERE name=?').get(n).id;
  ctx.trading.open(u, { float_cents: 0, readings: cs.map(c => ({ counter_id: c.id, value: 100 })) }); const sid = ctx.session(1).id;
  const sell = (n, qty, method) => { const p = pid(n), t = ctx.sales.priceItems([{ product_id: p, qty }])[0].line; return ctx.sales.createSale(u, { client_ref: 'pool-' + n + qty, items: [{ product_id: p, qty }], payments: [{ method, amount_cents: t }] }); };
  sell('Black & white copy A4', 30, 'cash'); sell('Black & white copy A4', 7, 'card'); sell('Black & white print A4', 5, 'cash');
  const used = { [cid('E72535', 'Copy A4')]: 12, [cid('M631', 'Copy A4')]: 39, [cid('E72535', 'Print A4')]: 5 };
  ctx.trading.close(u, { session_id: sid, counted_cents: 18500, count_detail: {}, card_batch_cents: 3500, banked_cents: 0, declared: true, readings: cs.map(c => ({ counter_id: c.id, value: 100 + (used[c.id] || 0) })) });
  const r = ctx.trading.recon(sid), copy = r.machines.find(m => m.counter === 'Copy A4'), print = r.machines.find(m => m.counter === 'Print A4');
  assert.deepEqual([copy.usage, copy.billable, copy.unaccounted, copy.value_cents, copy.flag], [51, 37, 14, 7000, true]); assert.deepEqual(copy.members.map(m => m.usage), [12, 39]);
  assert.deepEqual([print.usage, print.billable, print.flag], [5, 5, false], 'copies and prints are never mixed');
  assert.equal(r.machines.filter(m => m.flag).length, 1); assert.equal(r.machines.length, 10); assert.equal(r.machines.flatMap(m => m.members).length, 13);
  assert.match(x.prepare("SELECT detail FROM exceptions WHERE type='machine_variance'").get().detail, /M631 \(A4\): 39/); x.close();
});

test('closing readings become the next opening, and overnight prints and corrections carry through', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-carry-')), ctx = createApp({ dataDir: d, dbFile: path.join(d, 't.db'), uploadDir: path.join(d, 'u'), backupDir: path.join(d, 'b'), publicUrl: 'http://x', ocr: false, shopMachines: true, auditKey: 'k' }), x = ctx.db, T = ctx.trading;
  const user = (n, role) => ({ id: Number(x.prepare("INSERT INTO users(branch_id,username,name,role,pass_hash,created_at) VALUES(1,?,?,?,'x','2026')").run(n, n, role).lastInsertRowid), branch_id: 1, role, name: n }), u = user('closer', 'cashier'), u2 = user('opener', 'cashier'), o = user('boss', 'owner');
  const photo = n => Number(x.prepare("INSERT INTO files(token,name,mime,size,sha256,purpose,user_id,created_at) VALUES(?,?,'image/jpeg',1,?,'reading',?,'2026')").run('t' + n, 'p', 'h' + n, u.id).lastInsertRowid);
  ctx.saveSettings({ require_photos: true }, o);
  const cs = T.counters(1), all = (v, day) => cs.map(c => ({ counter_id: c.id, value: v, photo_id: photo(`${day}-${c.machine_id}-${c.id}`) })), n = t => x.prepare('SELECT COUNT(*) n FROM exceptions WHERE type=?').get(t).n;
  const close = (v, day) => T.close(u, { session_id: ctx.session(1).id, counted_cents: 0, count_detail: {}, banked_cents: 0, declared: true, readings: all(v, day) });
  assert.equal(T.openingNeeds(1).counters.length, 13); assert.throws(() => T.open(u, { float_cents: 0 }), /Enter the reading/, 'the first day needs readings');
  T.open(u, { float_cents: 0, readings: all(100, 'a') }); const s1 = ctx.session(1).id;
  assert.throws(() => T.close(u, { session_id: s1, counted_cents: 0, banked_cents: 0, declared: true, readings: all(150, 'x').map(({ photo_id, ...r }) => r) }), /Add a photo/); close(150, 'b');
  assert.deepEqual([T.openingNeeds(1).counters.length, T.openingNeeds(1).carried.count], [0, 13]);
  T.open(u2, { float_cents: 0, readings: all(999, 'c') }); const s2 = ctx.session(1).id, live = (s, ph) => x.prepare('SELECT * FROM readings WHERE session_id=? AND phase=? AND counter_id=? AND superseded_by IS NULL').get(s, ph, cs[0].id);
  assert.deepEqual([live(s2, 'open').value, live(s2, 'open').photo_id, live(s2, 'open').user_id], [150, live(s1, 'close').photo_id, u.id], 'typed openings cannot replace the closing');
  assert.equal(n('afterhours_usage') + n('photo_reused'), 0);
  assert.throws(() => T.correct(o, live(s2, 'open').id, { value: 160, note: 'hide some prints' }), /closing report/);
  T.correct(o, live(s1, 'close').id, { value: 145, note: 'misread the last digit' }); assert.deepEqual([live(s1, 'close').value, live(s2, 'open').value], [145, 145]);
  close(170, 'd'); assert.equal(T.recon(s2).machines.flatMap(m => m.members).find(m => m.counter_id === cs[0].id).usage, 25, 'everything since the last closing is counted, overnight included');
  T.approve(o, s1, { note: 'checked' }); assert.equal(n('afterhours_usage'), 0); T.correct(o, live(s2, 'open').id, { value: 146, note: 'closing was misread' }); assert.equal(n('afterhours_usage'), 1, 'a gap between two days is always reported');
  T.approve(o, s2, { note: 'checked' }); assert.throws(() => T.correct(o, live(s2, 'close').id, { value: 1, note: 'tamper' }), /locked/); x.close();
});

test('a machine needs a number or a photo; a photo without a number waits for a manager', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-either-')), ctx = createApp({ dataDir: d, dbFile: path.join(d, 't.db'), uploadDir: path.join(d, 'u'), backupDir: path.join(d, 'b'), publicUrl: 'http://x', ocr: false, shopMachines: true, auditKey: 'k' }), x = ctx.db, T = ctx.trading;
  const user = (n, role) => ({ id: Number(x.prepare("INSERT INTO users(branch_id,username,name,role,pass_hash,created_at) VALUES(1,?,?,?,'x','2026')").run(n, n, role).lastInsertRowid), branch_id: 1, role, name: n }), u = user('closer', 'cashier'), o = user('boss', 'owner');
  let k = 0; const photo = () => Number(x.prepare("INSERT INTO files(token,name,mime,size,sha256,purpose,user_id,created_at) VALUES(?,'p','image/jpeg',1,?,'reading',?,'2026')").run('t' + ++k, 'h' + k, u.id).lastInsertRowid);
  const cs = T.counters(1), a = cs.find(c => c.name === 'Copy A4' && c.machine.includes('M631')), n = t => x.prepare("SELECT COUNT(*) n FROM exceptions WHERE type=? AND status='open'").get(t).n;
  const close = rs => T.close(u, { session_id: ctx.session(1).id, counted_cents: 0, count_detail: {}, banked_cents: 0, declared: true, readings: rs }), nums = (v, own) => cs.map(c => ({ counter_id: c.id, value: v, ...(c.id === a.id ? own : {}) })), copy = s => T.recon(s).machines.find(m => m.counter === 'Copy A4');
  T.open(u, { float_cents: 0, readings: nums(100) }); const s1 = ctx.session(1).id;
  assert.throws(() => close(nums(100, { value: null })), /or upload a photo/); close(nums(100, { value: null, photo_id: photo() }));
  assert.deepEqual([copy(s1).waiting, copy(s1).usage, copy(s1).unaccounted, copy(s1).flag], [true, null, null, false]); assert.deepEqual([n('reading_needed'), n('machine_variance')], [1, 0]);
  assert.throws(() => T.approve(o, s1, { note: 'looks fine' }), /missing machine numbers/);
  T.open(u, { float_cents: 0 }); const s2 = ctx.session(1).id; close(nums(100, { value: 130 })); assert.deepEqual([copy(s2).waiting, copy(s2).flag], [true, false], 'the next day waits too');
  const id = x.prepare("SELECT id FROM readings WHERE session_id=? AND phase='close' AND counter_id=? AND superseded_by IS NULL").get(s1, a.id).id; T.correct(o, id, { value: 112, note: 'Read from the photo' });
  assert.deepEqual([copy(s1).usage, copy(s1).unaccounted, copy(s2).usage, copy(s2).unaccounted], [12, 12, 18, 18]); assert.deepEqual([n('reading_needed'), n('machine_variance')], [0, 2], 'both days are compared once the number is in');
  T.approve(o, s1, { note: 'checked' }); T.approve(o, s2, { note: 'checked' }); x.close();
});
