// Builds a separate demonstration system in ./data-demo and starts it.
// It never touches the real database: to remove all demonstration data, delete the data-demo folder.
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/auth.js';
import { loadConfig } from '../server/config.js';

const dir = path.resolve(process.env.DEMO_DIR || 'data-demo'), fresh = !fs.existsSync(path.join(dir, 'tippy.db')), PASS = 'Demo-Print-26';
const cfg = loadConfig({ dataDir: dir, demo: true, smtp: null, whatsapp: null });
const RealDate = Date; let offset = 0;
class ShiftedDate extends RealDate { constructor(...a) { a.length ? super(...a) : super(RealDate.now() + offset); } static now() { return RealDate.now() + offset; } }
if (fresh) {
  globalThis.Date = ShiftedDate;
  const ctx = createApp({ ...cfg, ocr: false }), { db } = ctx; ctx.setupToken = null;
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, int = (a, b) => a + Math.floor(rnd() * (b - a + 1)), pick = a => a[int(0, a.length - 1)];
  const user = (username, name, role) => { const id = db.prepare('INSERT INTO users(branch_id,username,name,role,pass_hash,must_change,created_at) VALUES(1,?,?,?,?,0,?)').run(username, name, role, hashPassword(PASS), new Date().toISOString()).lastInsertRowid; return db.prepare('SELECT * FROM users WHERE id=?').get(id); };
  const at = (daysAgo, hh, mm = 0) => { const n = new RealDate(), t = RealDate.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() - daysAgo, hh - 2, mm); offset = t - RealDate.now(); };
  const DAYS = 13; at(DAYS + 1, 9);
  const owner = user('owner', 'Demo Owner', 'owner'), manager = user('manager', 'Demo Manager', 'manager'), c1 = user('cashier1', 'Demo Cashier One', 'cashier'), c2 = user('cashier2', 'Demo Cashier Two', 'cashier'), des = user('designer', 'Demo Designer', 'designer'), op = user('operator', 'Demo Operator', 'operator');
  const prices = { 'Black & white copy A4': 200, 'Colour copy A4': 800, 'Black & white print A4': 300, 'Colour print A4': 1000, 'Black & white copy A3': 400, 'Colour copy A3': 1600, 'Scan & email': 500, 'Typing & editing': 4000, 'CV design & printing': 15000, 'Lamination A4': 2000, 'Lamination A3': 3500, Binding: 3500, 'Passport / ID photos': 8000, 'DTF print': 18000, 'UV-DTF print': 25000, 'Vinyl print': 28000, 'Sublimation print': 14000, 'Large-format print': 25000, Posters: 6000, 'Stationery labels': 4500, Banner: 32000, 'Personalised clothing': 19000, 'Personalised gift': 12000, 'Personalised ice-cream tub': 6500 };
  for (const [n, p] of Object.entries(prices)) db.prepare('UPDATE products SET price_cents=? WHERE name=?').run(p, n);
  db.prepare("UPDATE products SET open_price=1 WHERE price_cents IS NULL").run();
  const P = n => db.prepare('SELECT * FROM products WHERE name=?').get(n).id;
  db.prepare('INSERT INTO price_tiers VALUES(?,?,?),(?,?,?)').run(P('Black & white copy A4'), 50, 150, P('Black & white copy A4'), 200, 100);
  const mach = (name, type, cs) => { const id = db.prepare("INSERT INTO machines(branch_id,name,type,make_model) VALUES(1,?,?,'Example model')").run(name, type).lastInsertRowid; return cs.map(([n, u, tp, tu]) => db.prepare('INSERT INTO counters(machine_id,name,unit,tolerance_pct,tolerance_units) VALUES(?,?,?,?,?)').run(id, n, u, tp, tu).lastInsertRowid); };
  const [bw] = mach('Black & white copier', 'Black-and-white printer', [['Total', 'page', 1, 5]]), [ck, cc] = mach('Colour copier', 'Colour printer', [['Black', 'page', 1, 5], ['Colour', 'page', 1, 3]]), [dtf] = mach('DTF printer 580 mm', 'DTF printer', [['Metres printed', 'metre', 3, 0.5]]), [uv] = mach('UV-DTF printer 300 mm', 'UV-DTF printer', [['Metres printed', 'metre', 3, 0.5]]), [eco] = mach('Eco-solvent printer 1.8 m', 'Eco-solvent printer', [['Square metres', 'sqm', 3, 0.5]]), [subl] = mach('Sublimation printer 1.6 m', 'Sublimation printer', [['Metres printed', 'metre', 3, 0.5]]);
  const lk = (n, ...cs) => cs.forEach(([c, u = 1]) => db.prepare('INSERT INTO product_counters VALUES(?,?,?)').run(P(n), c, u));
  lk('Black & white copy A4', [bw], [ck]); lk('Black & white print A4', [bw], [ck]); lk('Black & white copy A3', [bw, 2]); lk('Colour copy A4', [cc]); lk('Colour print A4', [cc]); lk('Colour copy A3', [cc, 2]); lk('DTF print', [dtf]); lk('UV-DTF print', [uv]); lk('Vinyl print', [eco]); lk('Large-format print', [eco]); lk('Banner', [eco]); lk('Sublimation print', [subl]);
  const sup = db.prepare("INSERT INTO suppliers(name) VALUES('Example Paper Supplier')").run().lastInsertRowid;
  const st = (n, c, u, lvl, q, cost) => { const id = db.prepare('INSERT INTO stock_items(name,category,unit,reorder_level,supplier_id) VALUES(?,?,?,?,?)').run(n, c, u, lvl, sup).lastInsertRowid; ctx.tx(() => ctx.stock.move(manager, id, 'receipt', q, { cost_cents: cost, supplier_id: sup, reference: 'DEMO-1' })); return id; };
  const a4 = st('A4 paper 80 gsm', 'Paper', 'sheet', 2000, 22000, 14), a3 = st('A3 paper 80 gsm', 'Paper', 'sheet', 300, 1000, 30), film = st('DTF film 580 mm', 'Film', 'metre', 30, 200, 2200), pw = st('DTF powder', 'Powder', 'gram', 500, 5000, 25), vin = st('Vinyl roll', 'Vinyl', 'sqm', 20, 100, 5200), pouch = st('A4 laminating pouches', 'Other', 'item', 50, 110, 350), shirt = st('T-shirt blank', 'Garments', 'item', 15, 90, 6500), photo = st('Photographic paper', 'Paper', 'sheet', 20, 100, 400);
  const rule = (n, s, q) => db.prepare('INSERT INTO stock_rules VALUES(?,?,?)').run(P(n), s, q);
  for (const n of ['Black & white copy A4', 'Colour copy A4', 'Black & white print A4', 'Colour print A4']) rule(n, a4, 1); rule('Black & white copy A3', a3, 1); rule('Colour copy A3', a3, 1); rule('DTF print', film, 1.03); rule('DTF print', pw, 18); rule('Vinyl print', vin, 1.1); rule('Lamination A4', pouch, 1); rule('Personalised clothing', shirt, 1); rule('Passport / ID photos', photo, 1);
  ctx.saveSettings({ require_photos: false, discount_max_manager: 10, tolerance_pct: 1, tolerance_units: 3, cash_tolerance_cents: 500, vat_registered: false, open_time: '08:00', close_time: '17:00', deposit_min_pct: 50 }, owner);
  const cust = (name, company, limit = 0) => Number(db.prepare('INSERT INTO customers(name,company,phone,email,credit_limit_cents,consent_at,created_at) VALUES(?,?,?,?,?,?,?)').run(name, company, '000 000 0000', 'customer@example.com', limit, new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
  const cus = [cust('Example Customer A', 'Example School', 200000), cust('Example Customer B', 'Example Salon'), cust('Example Customer C', null)];
  const count = { [bw]: 184200, [ck]: 40110, [cc]: 67350, [dtf]: 812.4, [uv]: 96.2, [eco]: 433, [subl]: 250.5 }; let float = 50000, n = 0;
  const quickB = [['Black & white copy A4', 1, 40], ['Black & white copy A4', 1, 12], ['Black & white print A4', 1, 15], ['Colour copy A4', 1, 8], ['Colour print A4', 1, 6], ['Lamination A4', 1, 3], ['Scan & email', 1, 5], ['Binding', 1, 2], ['Passport / ID photos', 1, 1], ['CV design & printing', 1, 1]];
  const sell = (u, items, method, x = {}) => { const lines = items.map(([name, qty, counter_id]) => ({ product_id: P(name), qty, counter_id })); const priced = ctx.sales.priceItems(lines), tot = priced.reduce((a, l) => a + l.line, 0) - (x.discount || 0); n++; return ctx.sales.createSale(u, { client_ref: 'demo-sale-' + n, items: lines, discount_cents: x.discount || 0, approval_id: x.approval, customer_id: x.customer, payments: [{ method, amount_cents: tot, tendered_cents: method === 'cash' ? Math.ceil(tot / 5000) * 5000 : undefined, reference: method === 'cash' ? undefined : `DEMO${1000 + n}` }] }); };
  const readings = () => Object.entries(count).map(([c, val]) => ({ counter_id: Number(c), value: Math.round(val * 100) / 100 }));
  let jobs = 0;
  const makeJob = (title, item, qty, unit, to, dep) => {
    const j = ctx.jobs.create(unit ? manager : c1, { customer_id: pick(cus), title, specs: 'Demonstration job', assigned_to: Number(des.id), machine_id: db.prepare('SELECT machine_id FROM counters WHERE id=?').get(item === 'Banner' ? eco : dtf).machine_id, due_date: new RealDate(Date.now() + 4 * 864e5).toISOString().slice(0, 10), items: [{ product_id: P(item), qty, ...(unit ? { unit_cents: unit } : {}) }] }); jobs++;
    const F = ['quotation', 'awaiting_deposit', 'artwork', 'customer_approval', 'ready_for_production', 'in_production', 'quality_control', 'ready_for_collection'];
    for (const s of F.slice(0, F.indexOf(to) + 1)) { if (s === 'artwork') ctx.sales.pay(c1, db.prepare('SELECT sale_id FROM jobs WHERE id=?').get(j.id).sale_id, { method: 'eft', reference: 'DEMO-J' + jobs, amount_cents: Math.round(j.total_cents * dep) }); ctx.jobs.move(manager, j.id, { to: s, customer_approved: true, card_token: j.token }); if (s === 'in_production') { const c = item === 'Banner' ? eco : dtf; ctx.trading.logProduction(op, { kind: 'job', counter_id: Number(c), units: qty, job_id: j.id }); count[c] += qty; } }
  };
  for (let d = DAYS; d >= 0; d--) {
    at(d, 12); if (new Date().getUTCDay() === 0 && d) continue;
    const cashier = d % 2 ? c1 : c2; at(d, 7, 50); ctx.trading.open(cashier, { float_cents: float, readings: readings() });
    const sales = d ? int(16, 28) : 9;
    for (let i = 0; i < sales; i++) {
      at(d, 8 + Math.floor(i * 8 / sales), int(0, 59)); const u = rnd() < 0.7 ? cashier : cashier === c1 ? c2 : c1, [name, a, b] = pick(quickB), q = int(a, b), colour = name.startsWith('Colour'), pr = /copy|print A4/.test(name), c = colour ? cc : name.startsWith('Black') ? (rnd() < 0.8 ? bw : ck) : undefined;
      sell(u, [[name, q, c && Number(c)]], pick(['cash', 'cash', 'cash', 'card', 'card', 'eft'])); if (c && pr) count[c] += q;
    }
    if (d === 8) makeJob('Shop banner 3 × 1 m', 'Banner', 3, 0, 'ready_for_collection', 0.5); if (d === 3) makeJob('DTF transfers for club shirts', 'DTF print', 6, 0, 'in_production', 0.5); if (d === 1) makeJob('Market day banner', 'Banner', 2, 0, 'customer_approval', 1);
    if (d === 0) { makeJob('Salon price list design', 'Graphic design', 1, 45000, 'quotation', 0); const b = ctx.approvals.create(cashier, { type: 'refund', sale_id: db.prepare('SELECT id FROM sales WHERE session_id=? AND user_id=? ORDER BY id LIMIT 1').get(ctx.session(1).id, cashier.id).id, amount_cents: 200, method: 'cash', reason: 'Page was printed skew' }); break; }
    const t = int(2, 9); count[bw] += t; const log = ctx.trading.logProduction(op, { kind: 'test', counter_id: Number(bw), units: t, reason: 'Morning test and jam clearing' }); const ap = db.prepare("SELECT id FROM approvals WHERE status='pending' AND type='production' ORDER BY id DESC").get(); if (ap) ctx.approvals.decide(manager, ap.id, { approve: true });
    if (d === 5) count[bw] += 86; if (d === 2) count[cc] += 14; // deliberate discrepancies to demonstrate the controls
    at(d, 17, 10); const s = ctx.session(1), r = ctx.trading.recon(s.id), short = d === 5 ? 12000 : d === 9 ? -2000 : 0, counted = r.cash.expected - short; float = Math.min(50000, counted);
    ctx.trading.close(cashier, { session_id: s.id, counted_cents: counted, card_batch_cents: r.cash.methods.card, banked_cents: counted - float, declared: true, readings: readings() });
    if (d === 6) count[bw] += 23;
    at(d, 18); if (d > 5) ctx.trading.approve(owner, s.id, { note: 'Demonstration approval' });
    for (const p of db.prepare("SELECT id FROM payments WHERE method='eft' AND verified_at IS NULL AND amount_cents>0").all()) if (d > 1) ctx.sales.verifyPayment(owner, p.id);
  }
  offset = 0; ctx.saveSettings({ require_photos: true }, owner); db.close(); globalThis.Date = RealDate;
}
const ctx = createApp(cfg);
if (process.argv.includes('--seed-only')) { console.log('Demonstration data ready in', dir); process.exit(0); }
ctx.watch.start();
ctx.app.listen(cfg.port, () => console.log(`Demonstration system: http://localhost:${cfg.port}\nLogins: owner, manager, cashier1, cashier2, designer, operator. Password for all: ${PASS}\nTo remove all demonstration data, stop this and delete ${dir}`));
