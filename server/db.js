import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS branches (id INTEGER PRIMARY KEY, name TEXT NOT NULL, address TEXT, code TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT, updated_by INTEGER);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','manager','cashier','designer','operator')),
  pass_hash TEXT NOT NULL, must_change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
  failed INTEGER NOT NULL DEFAULT 0, locked_until TEXT, totp_secret TEXT, totp_on INTEGER NOT NULL DEFAULT 0, totp_last INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, last_seen TEXT NOT NULL, ip TEXT, agent TEXT);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  purpose TEXT NOT NULL, user_id INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id), name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'item',
  price_cents INTEGER CHECK(price_cents IS NULL OR price_cents >= 0), open_price INTEGER NOT NULL DEFAULT 0, quick INTEGER NOT NULL DEFAULT 0,
  barcode TEXT, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS price_tiers (product_id INTEGER NOT NULL REFERENCES products(id), min_qty REAL NOT NULL, price_cents INTEGER NOT NULL, PRIMARY KEY(product_id,min_qty));
CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), name TEXT NOT NULL, type TEXT NOT NULL, make_model TEXT, serial_no TEXT,
  integration TEXT NOT NULL DEFAULT 'manual', active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS counters (
  id INTEGER PRIMARY KEY, machine_id INTEGER NOT NULL REFERENCES machines(id), name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'page',
  tolerance_pct REAL, tolerance_units REAL, value_cents INTEGER, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS product_counters (product_id INTEGER NOT NULL REFERENCES products(id), counter_id INTEGER NOT NULL REFERENCES counters(id), units_per_qty REAL NOT NULL DEFAULT 1, PRIMARY KEY(product_id,counter_id));
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, company TEXT, phone TEXT, email TEXT, vat_no TEXT, credit_limit_cents INTEGER NOT NULL DEFAULT 0,
  consent_at TEXT, consent_by INTEGER, anonymised_at TEXT, created_at TEXT NOT NULL, created_by INTEGER);
CREATE TABLE IF NOT EXISTS trading_sessions (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), biz_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','approved')),
  opened_at TEXT NOT NULL, opened_by INTEGER NOT NULL REFERENCES users(id), float_cents INTEGER NOT NULL,
  closed_at TEXT, closed_by INTEGER REFERENCES users(id), counted_cents INTEGER, count_detail TEXT, card_batch_cents INTEGER, banked_cents INTEGER, close_note TEXT, declaration TEXT,
  approved_at TEXT, approved_by INTEGER REFERENCES users(id), approve_note TEXT, snapshot TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session ON trading_sessions(branch_id) WHERE status='open';
CREATE TABLE IF NOT EXISTS readings (
  id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES trading_sessions(id), counter_id INTEGER NOT NULL REFERENCES counters(id), phase TEXT NOT NULL CHECK(phase IN ('open','close')),
  value REAL NOT NULL, photo_id INTEGER REFERENCES files(id), note TEXT, user_id INTEGER NOT NULL, created_at TEXT NOT NULL,
  prev_value REAL, ocr_status TEXT, ocr_text TEXT, verified_by INTEGER, verified_at TEXT, superseded_by INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_reading ON readings(session_id,counter_id,phase) WHERE superseded_by IS NULL;
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL, job_no TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE, customer_id INTEGER NOT NULL REFERENCES customers(id), title TEXT NOT NULL,
  specs TEXT, measurements TEXT, materials TEXT, discount_cents INTEGER NOT NULL DEFAULT 0, total_cents INTEGER NOT NULL DEFAULT 0,
  assigned_to INTEGER REFERENCES users(id), machine_id INTEGER REFERENCES machines(id), due_date TEXT, status TEXT NOT NULL DEFAULT 'enquiry',
  sale_id INTEGER, approved_by_customer_at TEXT, stock_done INTEGER NOT NULL DEFAULT 0, release_approval_id INTEGER, created_by INTEGER NOT NULL, created_at TEXT NOT NULL, completed_at TEXT);
CREATE TABLE IF NOT EXISTS job_items (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id), product_id INTEGER NOT NULL REFERENCES products(id), description TEXT, qty REAL NOT NULL, unit_cents INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS job_files (job_id INTEGER NOT NULL REFERENCES jobs(id), file_id INTEGER NOT NULL REFERENCES files(id), PRIMARY KEY(job_id,file_id));
CREATE TABLE IF NOT EXISTS job_events (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id), user_id INTEGER NOT NULL, kind TEXT NOT NULL, from_status TEXT, to_status TEXT, note TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY, sale_no TEXT NOT NULL UNIQUE, client_ref TEXT NOT NULL UNIQUE, verify_token TEXT NOT NULL UNIQUE, branch_id INTEGER NOT NULL, session_id INTEGER NOT NULL REFERENCES trading_sessions(id),
  biz_date TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), synced_by INTEGER, customer_id INTEGER REFERENCES customers(id), job_id INTEGER REFERENCES jobs(id),
  subtotal_cents INTEGER NOT NULL, discount_cents INTEGER NOT NULL DEFAULT 0, total_cents INTEGER NOT NULL, vat_rate REAL NOT NULL DEFAULT 0, vat_cents INTEGER NOT NULL DEFAULT 0,
  approval_id INTEGER, offline INTEGER NOT NULL DEFAULT 0, offline_no TEXT, occurred_at TEXT NOT NULL, created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('completed','cancelled')), cancelled_at TEXT, cancelled_by INTEGER, cancel_reason TEXT);
CREATE INDEX IF NOT EXISTS sales_date ON sales(biz_date);
CREATE INDEX IF NOT EXISTS sales_session ON sales(session_id);
CREATE INDEX IF NOT EXISTS sales_customer ON sales(customer_id);
CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id), product_id INTEGER NOT NULL REFERENCES products(id), name TEXT NOT NULL, category TEXT NOT NULL, unit TEXT NOT NULL, description TEXT,
  qty REAL NOT NULL CHECK(qty>0), list_cents INTEGER, unit_cents INTEGER NOT NULL CHECK(unit_cents>=0), line_cents INTEGER NOT NULL, machine_id INTEGER, counter_id INTEGER REFERENCES counters(id), counter_units REAL NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS items_sale ON sale_items(sale_id);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id), session_id INTEGER NOT NULL REFERENCES trading_sessions(id), biz_date TEXT NOT NULL, user_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('sale','deposit','balance','refund','reversal')), method TEXT NOT NULL CHECK(method IN ('cash','card','eft','online')),
  amount_cents INTEGER NOT NULL, tendered_cents INTEGER, reference TEXT, verified_at TEXT, verified_by INTEGER, client_ref TEXT UNIQUE, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pay_sale ON payments(sale_id);
CREATE INDEX IF NOT EXISTS pay_session ON payments(session_id);
CREATE TABLE IF NOT EXISTS refunds (id INTEGER PRIMARY KEY, sale_id INTEGER NOT NULL REFERENCES sales(id), session_id INTEGER NOT NULL, biz_date TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents>0), method TEXT NOT NULL, reason TEXT NOT NULL, approval_id INTEGER NOT NULL, requested_by INTEGER NOT NULL, approved_by INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, summary TEXT NOT NULL, reason TEXT NOT NULL, amount_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','used')), requested_by INTEGER NOT NULL REFERENCES users(id), requested_at TEXT NOT NULL, decided_by INTEGER, decided_at TEXT, decision_note TEXT);
CREATE TABLE IF NOT EXISTS cash_movements (
  id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES trading_sessions(id), kind TEXT NOT NULL CHECK(kind IN ('expense','drop','add')), amount_cents INTEGER NOT NULL CHECK(amount_cents>0), reason TEXT NOT NULL, photo_id INTEGER,
  user_id INTEGER NOT NULL, approved_by INTEGER NOT NULL, approval_id INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drawer_events (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, user_id INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS production_logs (
  id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES trading_sessions(id), counter_id INTEGER NOT NULL REFERENCES counters(id), kind TEXT NOT NULL CHECK(kind IN ('job','test','damaged','reprint','maintenance','internal')),
  units REAL NOT NULL CHECK(units>0), job_id INTEGER REFERENCES jobs(id), reason TEXT, user_id INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('recorded','pending','approved','rejected')), approved_by INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact TEXT, phone TEXT, email TEXT, notes TEXT, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS stock_items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, unit TEXT NOT NULL, reorder_level REAL NOT NULL DEFAULT 0, cost_cents REAL NOT NULL DEFAULT 0, qty REAL NOT NULL DEFAULT 0, supplier_id INTEGER REFERENCES suppliers(id), active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS stock_rules (product_id INTEGER NOT NULL REFERENCES products(id), stock_id INTEGER NOT NULL REFERENCES stock_items(id), qty_per_unit REAL NOT NULL, PRIMARY KEY(product_id,stock_id));
CREATE TABLE IF NOT EXISTS stock_moves (
  id INTEGER PRIMARY KEY, stock_id INTEGER NOT NULL REFERENCES stock_items(id), kind TEXT NOT NULL CHECK(kind IN ('receipt','sale','production','waste','adjustment','stocktake','return')), qty REAL NOT NULL, cost_cents REAL NOT NULL DEFAULT 0,
  sale_id INTEGER, job_id INTEGER, machine_id INTEGER, supplier_id INTEGER, reference TEXT, note TEXT, user_id INTEGER NOT NULL, approval_id INTEGER, biz_date TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS moves_date ON stock_moves(biz_date);
CREATE TABLE IF NOT EXISTS exceptions (
  id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL, type TEXT NOT NULL, severity TEXT NOT NULL CHECK(severity IN ('info','warning','high')), title TEXT NOT NULL, detail TEXT, ref_type TEXT, ref_id INTEGER, user_id INTEGER, dedupe TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','investigating','resolved')), resolution TEXT, resolved_by INTEGER, resolved_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, channel TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', tries INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, sent_at TEXT);
CREATE TABLE IF NOT EXISTS customer_links (token_hash TEXT PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, user_id INTEGER, username TEXT, action TEXT NOT NULL, entity TEXT, entity_id INTEGER, data TEXT, ip TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE VIEW IF NOT EXISTS sale_balance AS SELECT s.id sale_id,
  COALESCE((SELECT SUM(amount_cents) FROM payments WHERE sale_id=s.id),0) paid_cents, COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE sale_id=s.id),0) refunded_cents,
  CASE WHEN s.status='cancelled' THEN 0 ELSE s.total_cents-COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE sale_id=s.id),0)-COALESCE((SELECT SUM(amount_cents) FROM payments WHERE sale_id=s.id),0) END balance_cents
  FROM sales s;
`;

// Rules enforced by the database itself, so that a bug (or a new screen) in the application cannot bypass them.
const noDelete = ['sales', 'sale_items', 'payments', 'refunds', 'audit_log', 'readings', 'trading_sessions', 'production_logs', 'stock_moves', 'cash_movements', 'drawer_events', 'approvals', 'exceptions', 'jobs', 'job_events', 'users', 'files'];
const frozen = {
  audit_log: '*', sale_items: '*', refunds: '*', cash_movements: '*', drawer_events: '*', stock_moves: '*', job_events: '*', files: '*',
  sales: 'sale_no,client_ref,verify_token,branch_id,session_id,biz_date,user_id,synced_by,customer_id,job_id,subtotal_cents,discount_cents,total_cents,vat_rate,vat_cents,approval_id,offline,offline_no,occurred_at,created_at',
  payments: 'sale_id,session_id,biz_date,user_id,kind,method,amount_cents,tendered_cents,reference,client_ref,created_at',
  readings: 'session_id,counter_id,phase,value,photo_id,note,user_id,created_at,prev_value',
  production_logs: 'session_id,counter_id,kind,units,job_id,reason,user_id,created_at',
  approvals: 'type,payload,summary,reason,amount_cents,requested_by,requested_at',
  exceptions: 'type,severity,title,detail,ref_type,ref_id,user_id,created_at',
};
function triggers() {
  let s = '';
  for (const t of noDelete) s += `CREATE TRIGGER IF NOT EXISTS nd_${t} BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT,'${t}: records cannot be deleted'); END;`;
  for (const [t, cols] of Object.entries(frozen)) s += `CREATE TRIGGER IF NOT EXISTS fz_${t} BEFORE UPDATE ${cols === '*' ? '' : 'OF ' + cols} ON ${t} BEGIN SELECT RAISE(ABORT,'${t}: recorded values cannot be changed'); END;`;
  s += `CREATE TRIGGER IF NOT EXISTS cancel_final BEFORE UPDATE ON sales WHEN OLD.status='cancelled' BEGIN SELECT RAISE(ABORT,'sales: a cancelled sale is final'); END;`;
  s += `CREATE TRIGGER IF NOT EXISTS session_final BEFORE UPDATE ON trading_sessions WHEN OLD.status='approved' BEGIN SELECT RAISE(ABORT,'trading_sessions: approved reports are locked'); END;`;
  s += `CREATE TRIGGER IF NOT EXISTS session_opening BEFORE UPDATE OF branch_id,biz_date,opened_at,opened_by,float_cents ON trading_sessions BEGIN SELECT RAISE(ABORT,'trading_sessions: opening values are locked'); END;`;
  s += `CREATE TRIGGER IF NOT EXISTS session_closing BEFORE UPDATE OF counted_cents,count_detail,card_batch_cents,banked_cents,closed_by,closed_at,declaration ON trading_sessions WHEN OLD.status<>'open' BEGIN SELECT RAISE(ABORT,'trading_sessions: closing values are locked'); END;`;
  for (const [t, ev] of [['readings', 'INSERT'], ['payments', 'INSERT'], ['sales', 'INSERT'], ['cash_movements', 'INSERT'], ['production_logs', 'INSERT']])
    s += `CREATE TRIGGER IF NOT EXISTS lock_${t} BEFORE ${ev} ON ${t} WHEN (SELECT status FROM trading_sessions WHERE id=NEW.session_id)='approved' BEGIN SELECT RAISE(ABORT,'${t}: this trading session is approved and locked'); END;`;
  return s;
}

export function openDb(file, shopMachines) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA + triggers());
  if (!db.prepare('SELECT 1 FROM branches').get()) { seedBase(db); if (shopMachines) { seedShop(db); seedMachines(db); } }
  return db;
}

// Structure only. Prices and tolerances are deliberately left blank for management.
function seedBase(db) {
  db.prepare(`INSERT INTO branches(name,address,code) VALUES('Tippy Print Florida','10 Goldman Street, Florida, Johannesburg','FLO')`).run();
  const cats = {
    'Copies & printing': [['Black & white copy A4', 'page', 1], ['Colour copy A4', 'page', 1], ['Black & white print A4', 'page', 1], ['Colour print A4', 'page', 1], ['Black & white copy A3', 'page', 0], ['Black & white print A3', 'page', 0], ['Colour copy A3', 'page', 0]],
    'Office services': [['Scan & email', 'page', 1], ['Typing & editing', 'page', 0], ['CV design & printing', 'item', 1], ['Lamination A4', 'sheet', 1], ['Lamination A3', 'sheet', 0], ['Binding', 'item', 1]],
    'Photos': [['Passport / ID photos', 'item', 1]],
    'Production printing': [['DTF print', 'metre', 0], ['UV-DTF print', 'metre', 0], ['Vinyl print', 'sqm', 0], ['Sublimation print', 'metre', 0], ['Large-format print', 'sqm', 0]],
    'Business stationery': [['Business cards', 'job', 0], ['Flyers', 'job', 0], ['Posters', 'item', 0], ['Stationery labels', 'sheet', 0]],
    'Signage': [['Banner', 'sqm', 0], ['Signage', 'job', 0]],
    'Clothing & gifts': [['Personalised clothing', 'item', 0], ['Personalised gift', 'item', 0], ['Personalised ice-cream tub', 'item', 0], ['Promotional product', 'item', 0]],
    'Design': [['Graphic design', 'design', 0]],
    'Other': [['Other service', 'item', 0]],
  };
  const c = db.prepare('INSERT INTO categories(name,sort) VALUES(?,?)'), p = db.prepare('INSERT INTO products(category_id,name,unit,quick) VALUES(?,?,?,?)');
  Object.entries(cats).forEach(([n, ps], i) => { const id = c.run(n, i).lastInsertRowid; for (const [name, unit, q] of ps) p.run(id, name, unit, q); });
}

const readJson = f => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));

// shop-prices.json is the counter price list (rand). shop-catalogue.json holds the other products of shop.turningpointgrp.co.za (cents).
// Where both had the same product, only the counter price list entry is kept, so the till never offers two prices for one thing.
function seedShop(db) {
  db.prepare("UPDATE categories SET name='DTF, UV-DTF & vinyl' WHERE name='Production printing'").run();
  const category = (name, sort) => db.prepare('SELECT id FROM categories WHERE name=?').get(name)?.id ?? db.prepare('INSERT INTO categories(name,sort) VALUES(?,?)').run(name, sort).lastInsertRowid;
  Object.entries(readJson('./shop-prices.json')).forEach(([cat, items], i) => {
    const c = category(cat, i);
    for (const x of items) {
      // "minimum" is a "From" price; no price means every job is quoted. Both are entered at the till.
      const cents = x.price === null ? null : x.price * 100, open = x.minimum || x.price === null ? 1 : 0;
      const old = db.prepare('SELECT id FROM products WHERE name=?').get(x.was ?? x.name)?.id;
      const id = old ?? db.prepare('INSERT INTO products(category_id,name,quick) VALUES(?,?,?)').run(c, x.name, x.quick ?? 0).lastInsertRowid;
      db.prepare('UPDATE products SET category_id=?,name=?,unit=?,price_cents=?,open_price=?,barcode=? WHERE id=?').run(c, x.name, x.unit, cents, open, x.code ?? null, id);
    }
  });
  Object.entries(readJson('./shop-catalogue.json')).forEach(([cat, items], i) => {
    const c = category(cat, 20 + i);
    for (const [name, unit, cents, code, tiers = []] of items) {
      const p = db.prepare('INSERT INTO products(category_id,name,unit,price_cents,barcode) VALUES(?,?,?,?,?)').run(c, name, unit, cents, code).lastInsertRowid;
      for (const [min, t] of tiers) db.prepare('INSERT INTO price_tiers VALUES(?,?,?)').run(p, min, t);
    }
  });
  // Hide the unpriced placeholders the lists replace. A3 printing stays: the HP does it, but it still needs a price.
  db.prepare("UPDATE products SET active=0 WHERE price_cents IS NULL AND open_price=0 AND name<>'Black & white print A3'").run();
  db.prepare('UPDATE categories SET active=0 WHERE id NOT IN (SELECT category_id FROM products WHERE active=1)').run();
}

// The machines in the Florida shop. Serial numbers are left out because this repository is public: add them under Machines.
// HP LaserJets: from photos of their Usage Page. Each counter is one row, and its "Total" column counts an A3 side once.
// The HP Smart Tank 585 takes paper up to A4 and legal. It and the AM.CO.ZA machines: how the exact models show their totals still has to be checked in the shop.
// Cut sheets use a share of the roll by area: A3 on 580 mm film is 0.297 x 0.42 / 0.58 = 0.215 m. Gaps between prints are extra.
function seedMachines(db) {
  const all = (units, ...names) => names.map(n => [n, units]), LF = 'AM.CO.ZA, XP600 heads';
  const list = [
    ['HP E72535 (A3 and A4)', 'Black-and-white printer', 'HP LaserJet MFP E72535', 'page', { 'Print A4': all(1, 'Black & white print A4', 'Scan and print'), 'Print A3': all(1, 'Black & white print A3'), 'Copy A4': all(1, 'Black & white copy A4', 'ID copy, front and back – black & white'), 'Copy A3': all(1, 'Black & white copy A3'), 'Scans sent': all(1, 'Document scanning') }],
    ['HP M631 (A4)', 'Black-and-white printer', 'HP LaserJet MFP M631', 'page', { 'Print A4': all(1, 'Black & white print A4', 'Scan and print'), 'Copy A4': all(1, 'Black & white copy A4', 'ID copy, front and back – black & white'), 'Scans sent': all(1, 'Document scanning') }],
    ['HP colour inkjet', 'Colour printer', 'HP Smart Tank 585', 'page', { 'Total pages': all(1, 'Colour copy A4', 'Colour print A4', 'ID copy, front and back – colour') }],
    ['DTF printer 580 mm', 'DTF printer', LF, 'metre', { 'Metres printed': [...all(1, 'DTF per metre (580 mm)'), ['DTF A3', 0.215], ['DTF A4', 0.108], ['DTF A5', 0.054], ['DTF name print (25 × 8 cm)', 0.034], ['DTF A3 Both Sides', 0.43]] }],
    ['UV-DTF printer 300 mm', 'UV-DTF printer', LF, 'metre', { 'Metres printed': [...all(1, 'UV-DTF per metre (300 mm)'), ['UV-DTF A4', 0.21]] }],
    ['Eco-solvent printer 1.8 m', 'Eco-solvent printer', LF, 'metre', { 'Metres printed': all(1, 'Vinyl printing per metre') }],
    ['Sublimation printer 1.6 m', 'Sublimation printer', LF, 'metre', { 'Metres printed': [] }],
  ];
  for (const [name, type, model, unit, counters] of list) {
    const m = db.prepare('INSERT INTO machines(branch_id,name,type,make_model) VALUES(1,?,?,?)').run(name, type, model).lastInsertRowid;
    for (const [counter, products] of Object.entries(counters)) {
      const c = db.prepare('INSERT INTO counters(machine_id,name,unit) VALUES(?,?,?)').run(m, counter, unit).lastInsertRowid;
      for (const [product, units] of products) if (!db.prepare('INSERT INTO product_counters SELECT id,?,? FROM products WHERE name=?').run(c, units, product).changes) throw new Error(`Unknown product: ${product}`);
    }
  }
}
