import crypto from 'node:crypto';
import { can } from './auth.js';
import { AppError, bizDate, fail, now, r3, rand, sha, token, v } from './lib.js';

export const METHODS = ['cash', 'card', 'eft', 'online'];

export function salesModule(ctx) {
  const { db } = ctx;
  const get = (t, id) => db.prepare(`SELECT * FROM ${t} WHERE id=?`).get(id);
  const userName = id => db.prepare('SELECT name FROM users WHERE id=?').get(id)?.name;

  function listPrice(p, qty) {
    const t = db.prepare('SELECT price_cents FROM price_tiers WHERE product_id=? AND min_qty<=? ORDER BY min_qty DESC LIMIT 1').get(p.id, qty);
    return t ? t.price_cents : p.price_cents;
  }
  // Turns client input into priced lines. Prices always come from the server's price list.
  function priceItems(items, { job } = {}) {
    if (!v.arr(items, 'Items', 100).length) fail('Add at least one item');
    return items.map(i => {
      const p = get('products', v.id(i.product_id, 'Product'));
      if (!p) fail('Product not found');
      const qty = v.num(i.qty, `Quantity of ${p.name}`, { min: 0.001, max: 1e6 });
      if (['page', 'item', 'sheet', 'job', 'design'].includes(p.unit) && !Number.isInteger(qty)) fail(`${p.name} is sold in whole units`);
      const given = v.cents(i.unit_cents, `Price of ${p.name}`, { opt: true });
      // A price on an "entered at the till" product is its minimum: going below it counts as a discount.
      const low = p.open_price && p.price_cents !== null && given !== null && given < p.price_cents;
      const list = p.open_price ? (low ? p.price_cents : null) : listPrice(p, qty);
      if (given === null && list === null) fail(p.open_price ? `Enter a price for ${p.name}` : `${p.name} has no price yet. Ask a manager to set one.`);
      const unit = given ?? list;
      let counter = null;
      if (!job) {
        const opts = db.prepare('SELECT pc.*, c.machine_id, c.name cname, m.name mname FROM product_counters pc JOIN counters c ON c.id=pc.counter_id JOIN machines m ON m.id=c.machine_id WHERE pc.product_id=? AND c.active=1 AND m.active=1').all(p.id);
        if (opts.length) {
          // Staff do not choose a machine. A product that several machines can print is checked against
          // those machines together (see recon), so the first counter only marks the group.
          counter = opts.find(o => o.counter_id === i.counter_id) ?? (opts.length === 1 ? opts[0] : { ...opts[0], machine_id: null });
        }
      }
      return { p, qty, list, unit, line: Math.round(qty * unit), description: v.str(i.description, 'Description', { opt: true, max: 200 }), counter };
    });
  }
  // How far below (or above) the price list a cart is, and whether this user may do it alone.
  function assess(user, lines, discount) {
    const subtotal = lines.reduce((a, l) => a + l.line, 0);
    if (discount > subtotal) fail('Discount is larger than the sale');
    const listTotal = lines.reduce((a, l) => a + Math.round(l.qty * (l.list ?? l.unit)), 0);
    const off = listTotal - subtotal + discount;
    const pct = listTotal ? off / listTotal * 100 : 0;
    const changed = lines.some(l => l.list !== null && l.unit !== l.list);
    const cap = user.role === 'owner' ? 100 : user.role === 'manager' ? ctx.set('discount_max_manager') : ctx.set('discount_max_cashier');
    const above = lines.some(l => l.list !== null && l.unit > l.list);
    const quoted = lines.some(l => l.p.open_price && l.p.price_cents === null); // no price list to compare with
    return { subtotal, off, pct, needs: user.role !== 'owner' && ((quoted && !can(user, 'approve')) || (off > 0 && pct > cap + 1e-9) || above || (changed && cap === 0)) };
  }
  const cartKey = (lines, discount) => sha(JSON.stringify([lines.map(l => [l.p.id, l.qty, l.unit]), discount]));
  function checkCart(user, lines, discount, approval_id, what) {
    const a = assess(user, lines, discount);
    if (!a.needs) return { ...a, approval: null };
    const ap = approval_id && get('approvals', approval_id);
    if (!ap || ap.type !== 'discount' || ap.status !== 'approved' || JSON.parse(ap.payload).key !== cartKey(lines, discount))
      ctx.block('This price or discount needs approval from a manager or the owner.', () => {
        ctx.audit(user, 'discount.blocked', what, null, { off: a.off, pct: r3(a.pct) });
        if (a.off > 0) ctx.raise({ type: 'unauthorised_discount', severity: 'warning', branch_id: user.branch_id, title: `Unapproved discount attempted by ${user.name}`, detail: `${rand(a.off)} (${a.pct.toFixed(1)}%) off list price`, user_id: user.id, dedupe: `ud:${user.id}:${now().slice(0, 16)}` });
      }, 403, 'approval');
    if (db.prepare("UPDATE approvals SET status='used' WHERE id=? AND status='approved'").run(ap.id).changes !== 1) fail('That approval has already been used');
    return { ...a, approval: ap.id };
  }

  function nextNo(prefix, table, col, date) {
    const base = `${prefix}-${date.replaceAll('-', '').slice(2)}-`;
    const last = db.prepare(`SELECT ${col} n FROM ${table} WHERE ${col} LIKE ? ORDER BY id DESC LIMIT 1`).get(base + '%')?.n;
    return base + String(last ? Number(last.slice(base.length)) + 1 : 1).padStart(4, '0');
  }
  const branchCode = id => db.prepare('SELECT code FROM branches WHERE id=?').get(id).code;

  function addPayment(user, sale, session, p, kind) {
    v.one(p.method, METHODS, 'Payment method');
    const amount = v.cents(p.amount_cents, 'Payment amount', { min: 1 });
    const ref = v.str(p.reference, 'Reference', { opt: true, max: 80 });
    if (p.method === 'card' && ctx.set('card_ref_required') && !ref) fail('Enter the Yoco reference from the card slip');
    if (['eft', 'online'].includes(p.method) && !ref) fail('Enter the payment reference');
    const tendered = p.method === 'cash' ? v.cents(p.tendered_cents, 'Cash received', { opt: true }) : null;
    if (tendered !== null && tendered < amount) fail('Cash received is less than the amount due');
    if (ref && p.method !== 'cash') {
      const dup = db.prepare('SELECT s.sale_no FROM payments p JOIN sales s ON s.id=p.sale_id WHERE p.method=? AND p.reference=? COLLATE NOCASE AND p.amount_cents>0 AND p.sale_id<>?').get(p.method, ref, sale.id);
      if (dup) ctx.raise({ type: 'duplicate_reference', severity: 'warning', branch_id: sale.branch_id, title: `Payment reference used twice: ${ref}`, detail: `${sale.sale_no} and ${dup.sale_no}`, ref_type: 'sale', ref_id: sale.id, user_id: user.id });
    }
    return db.prepare('INSERT INTO payments(sale_id,session_id,biz_date,user_id,kind,method,amount_cents,tendered_cents,reference,client_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(sale.id, session.id, session.biz_date, user.id, kind, p.method, amount, tendered, ref, p.client_ref ? v.str(p.client_ref, 'Reference id', { max: 80 }) : null, now()).lastInsertRowid;
  }

  function createSale(user, b, ip) {
    return ctx.tx(() => {
      const cref = v.str(b.client_ref, 'Sale reference', { min: 8, max: 80 });
      const prior = db.prepare('SELECT * FROM sales WHERE client_ref=?').get(cref);
      if (prior) { if (prior.branch_id !== user.branch_id) fail('Not found', 404); return { ...detail(prior.id), duplicate: true }; }
      const offline = b.offline === true, today = ctx.today();
      let session = ctx.session(user.branch_id), late = false;
      let occurred = now(), seller = user;
      if (offline) {
        const t = Date.parse(b.occurred_at); if (Number.isNaN(t) || t > Date.now() + 3e5) fail('Offline sale time is not valid');
        occurred = new Date(t).toISOString();
        const orig = b.session_id && db.prepare('SELECT * FROM trading_sessions WHERE id=? AND branch_id=?').get(v.id(b.session_id, 'Session'), user.branch_id);
        if (orig && orig.status !== 'approved') { late = orig.status === 'closed'; session = orig; } else if (orig) late = true;
        if (b.offline_user_id && b.offline_user_id !== user.id) { const u = get('users', v.id(b.offline_user_id, 'Employee')); if (!u || !can(u, 'sale')) fail('Offline employee not found'); seller = u; }
      }
      if (!session) ctx.needSession(user.branch_id);
      const lines = priceItems(b.items);
      const discount = v.cents(b.discount_cents ?? 0, 'Discount');
      let chk, mismatch = 0;
      if (offline) {
        // The customer has already paid and left, so record what happened and flag any difference instead of refusing it.
        const subtotal = lines.reduce((a, l) => a + l.line, 0), list = lines.reduce((a, l) => a + Math.round(l.qty * (l.list ?? l.unit)), 0);
        chk = { subtotal, off: list - subtotal + discount, approval: null }; mismatch = chk.off;
        if (discount > subtotal) fail('Discount is larger than the sale');
      } else chk = checkCart(user, lines, discount, b.approval_id, 'sale');
      const total = chk.subtotal - discount;
      const customer = b.customer_id ? get('customers', v.id(b.customer_id, 'Customer')) || fail('Customer not found') : null;
      const pays = v.arr(b.payments ?? [], 'Payments', 6), paid = pays.reduce((a, p) => a + v.cents(p.amount_cents, 'Payment amount', { min: 1 }), 0);
      if (paid > total) fail('Payments are more than the total');
      if (paid < total) {
        if (!b.on_account) fail(`Payment is short by ${rand(total - paid)}`);
        if (offline) fail('Account sales are not available offline');
        if (!customer) fail('Choose the customer whose account will be charged');
        const owing = customerOwing(customer.id);
        if (owing + total - paid > customer.credit_limit_cents) fail(`This would take ${customer.name} over the credit limit of ${rand(customer.credit_limit_cents)} (now owing ${rand(owing)}).`, 409);
      }
      const sale = insertSale({ user: seller, synced_by: seller.id !== user.id ? user.id : null, session, cref, customer, job_id: null, lines, chk, discount, total, offline, offline_no: b.offline_no, occurred });
      for (const p of pays) addPayment(seller, sale, session, p, 'sale');
      for (const l of lines) ctx.stock.consume(user, l.p.id, l.qty, { kind: 'sale', sale_id: sale.id, machine_id: l.counter?.machine_id });
      ctx.audit(user, 'sale.create', 'sale', sale.id, { sale_no: sale.sale_no, total, discount, off_list: chk.off || undefined, offline: offline || undefined }, ip);
      if (mismatch) ctx.raise({ type: 'offline_price', severity: 'warning', branch_id: user.branch_id, title: `Offline sale ${sale.sale_no} differs from the price list`, detail: `Difference ${rand(mismatch)}. Prices may have changed while the device was offline.`, ref_type: 'sale', ref_id: sale.id, user_id: seller.id });
      if (offline && lines.some(l => l.p.open_price)) ctx.raise({ type: 'offline_price', severity: 'warning', branch_id: user.branch_id, title: `Offline sale ${sale.sale_no} has a price typed in without approval`, detail: `Total ${rand(total)}. The till does not normally allow this offline.`, ref_type: 'sale', ref_id: sale.id, user_id: seller.id });
      if (late || seller.id !== user.id) ctx.raise({ type: 'offline_late', severity: 'warning', branch_id: user.branch_id, title: `Offline sale ${sale.sale_no} ${late ? 'arrived after closing' : 'was synced by another employee'}`, detail: `Sold by ${seller.name}, synced by ${user.name}.`, ref_type: 'sale', ref_id: sale.id, user_id: seller.id });
      if (chk.off > 0) pattern(seller, 'discount', "SELECT COUNT(*) n FROM sales s WHERE user_id=? AND biz_date=? AND (discount_cents>0 OR EXISTS(SELECT 1 FROM sale_items i WHERE i.sale_id=s.id AND i.unit_cents<i.list_cents))", 'flag_discounts', 'discounted sales');
      return detail(sale.id);
    });
  }
  function insertSale(x) {
    const vat = ctx.set('vat_registered') === true ? ctx.set('vat_rate') : 0, d = x.session.biz_date;
    const row = {
      sale_no: nextNo(branchCode(x.user.branch_id), 'sales', 'sale_no', d), client_ref: x.cref, verify_token: token(16), branch_id: x.user.branch_id, session_id: x.session.id, biz_date: d, user_id: x.user.id, synced_by: x.synced_by ?? null,
      customer_id: x.customer?.id ?? null, job_id: x.job_id, subtotal_cents: x.chk.subtotal, discount_cents: x.discount, total_cents: x.total, vat_rate: vat, vat_cents: Math.round(x.total * vat / (100 + vat)), approval_id: x.chk.approval,
      offline: x.offline ? 1 : 0, offline_no: x.offline ? v.str(x.offline_no, 'Offline number', { opt: true, max: 40 }) : null, occurred_at: x.occurred, created_at: now(),
    };
    const k = Object.keys(row), id = db.prepare(`INSERT INTO sales(${k}) VALUES(${k.map(c => '@' + c)})`).run(row).lastInsertRowid;
    const ins = db.prepare('INSERT INTO sale_items(sale_id,product_id,name,category,unit,description,qty,list_cents,unit_cents,line_cents,machine_id,counter_id,counter_units) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const l of x.lines) ins.run(id, l.p.id, l.p.name, get('categories', l.p.category_id).name, l.p.unit, l.description, l.qty, l.list, l.unit, l.line, l.counter?.machine_id ?? null, l.counter?.counter_id ?? null, l.counter ? r3(l.qty * l.counter.units_per_qty) : 0);
    return get('sales', id);
  }
  const customerOwing = id => db.prepare('SELECT COALESCE(SUM(b.balance_cents),0) n FROM sales s JOIN sale_balance b ON b.sale_id=s.id WHERE s.customer_id=?').get(id).n;

  function detail(id) {
    const s = db.prepare(`SELECT s.*, b.paid_cents, b.refunded_cents, b.balance_cents, u.name user_name, c.name customer_name, c.email customer_email, c.phone customer_phone, j.job_no FROM sales s JOIN sale_balance b ON b.sale_id=s.id JOIN users u ON u.id=s.user_id LEFT JOIN customers c ON c.id=s.customer_id LEFT JOIN jobs j ON j.id=s.job_id WHERE s.id=?`).get(id);
    if (!s) fail('Sale not found', 404);
    s.items = db.prepare('SELECT i.*, m.name machine FROM sale_items i LEFT JOIN machines m ON m.id=i.machine_id WHERE sale_id=? ORDER BY i.id').all(id);
    s.payments = db.prepare('SELECT p.*, u.name user_name FROM payments p JOIN users u ON u.id=p.user_id WHERE sale_id=? ORDER BY p.id').all(id);
    s.refunds = db.prepare('SELECT r.*, a.name approved_name, q.name requested_name FROM refunds r JOIN users a ON a.id=r.approved_by JOIN users q ON q.id=r.requested_by WHERE sale_id=?').all(id);
    s.pay_status = payStatus(s);
    s.verify_url = `${ctx.cfg.publicUrl}/r/${s.verify_token}`;
    delete s.client_ref;
    return s;
  }
  function payStatus(s) { return s.status === 'cancelled' ? 'cancelled' : s.refunded_cents >= s.total_cents && s.refunded_cents > 0 ? 'refunded' : s.balance_cents <= 0 ? (s.refunded_cents ? 'part refunded' : 'paid') : s.paid_cents > 0 ? 'part paid' : 'unpaid'; }
  function mayView(user, s) {
    if (s.branch_id !== user.branch_id && user.role !== 'owner') fail('Sale not found', 404);
    if (can(user, 'history')) return;
    const from = new Date(Date.now() - (ctx.set('history_days_cashier') - 1) * 864e5);
    if (s.user_id !== user.id || s.biz_date < bizDate(from)) ctx.block('You do not have access to this transaction', () => ctx.audit(user, 'access.denied', 'sale', s.id));
  }
  function list(user, q) {
    const w = ['1=1'], a = [];
    if (user.role !== 'owner') { w.push('s.branch_id=?'); a.push(user.branch_id); }
    if (!can(user, 'history')) { w.push('s.user_id=? AND s.biz_date>=?'); a.push(user.id, bizDate(new Date(Date.now() - (ctx.set('history_days_cashier') - 1) * 864e5))); }
    if (q.from) { w.push('s.biz_date>=?'); a.push(v.date(q.from, 'From')); }
    if (q.to) { w.push('s.biz_date<=?'); a.push(v.date(q.to, 'To')); }
    if (q.user_id) { w.push('s.user_id=?'); a.push(Number(q.user_id)); }
    if (q.customer_id) { w.push('s.customer_id=?'); a.push(Number(q.customer_id)); }
    if (q.session_id) { w.push('s.session_id=?'); a.push(Number(q.session_id)); }
    if (q.product_id) { w.push('EXISTS(SELECT 1 FROM sale_items i WHERE i.sale_id=s.id AND i.product_id=?)'); a.push(Number(q.product_id)); }
    if (q.machine_id) { w.push('EXISTS(SELECT 1 FROM sale_items i WHERE i.sale_id=s.id AND i.machine_id=?)'); a.push(Number(q.machine_id)); }
    if (q.method) { w.push('EXISTS(SELECT 1 FROM payments p WHERE p.sale_id=s.id AND p.method=?)'); a.push(String(q.method)); }
    if (q.status === 'cancelled') w.push("s.status='cancelled'");
    if (q.status === 'owing') w.push('b.balance_cents>0');
    if (q.status === 'refunded') w.push('b.refunded_cents>0');
    if (q.status === 'discounted') w.push('(s.discount_cents>0 OR EXISTS(SELECT 1 FROM sale_items i WHERE i.sale_id=s.id AND i.unit_cents<i.list_cents))');
    if (q.q) { w.push('(s.sale_no LIKE ? OR s.offline_no LIKE ? OR c.name LIKE ? OR EXISTS(SELECT 1 FROM payments p WHERE p.sale_id=s.id AND p.reference LIKE ?))'); const l = `%${String(q.q).slice(0, 60)}%`; a.push(l, l, l, l); }
    const rows = db.prepare(`SELECT s.id,s.sale_no,s.biz_date,s.occurred_at,s.total_cents,s.discount_cents,s.status,s.offline,s.job_id,u.name user_name,c.name customer_name,b.paid_cents,b.refunded_cents,b.balance_cents,
      (SELECT GROUP_CONCAT(name||' × '||(CASE WHEN qty=CAST(qty AS INT) THEN CAST(qty AS INT) ELSE qty END),', ') FROM sale_items WHERE sale_id=s.id) items,(SELECT GROUP_CONCAT(DISTINCT method) FROM payments WHERE sale_id=s.id) methods
      FROM sales s JOIN sale_balance b ON b.sale_id=s.id JOIN users u ON u.id=s.user_id LEFT JOIN customers c ON c.id=s.customer_id WHERE ${w.join(' AND ')} ORDER BY s.id DESC LIMIT 300`).all(...a);
    return rows.map(r => ({ ...r, pay_status: payStatus(r) }));
  }

  function pay(user, saleId, b, ip) {
    return ctx.tx(() => {
      const s = detail(saleId);
      if (s.branch_id !== user.branch_id) fail('Sale not found', 404);
      if (b.client_ref && db.prepare('SELECT 1 FROM payments WHERE client_ref=? AND sale_id=?').get(b.client_ref, saleId)) return s;
      if (s.balance_cents <= 0) fail('Nothing is owing on this sale');
      const session = ctx.needSession(user.branch_id), amt = v.cents(b.amount_cents, 'Payment amount', { min: 1 });
      if (amt > s.balance_cents) fail(`Only ${rand(s.balance_cents)} is owing`);
      const id = addPayment(user, s, session, b, s.job_id && s.paid_cents === 0 && amt < s.balance_cents ? 'deposit' : 'balance');
      ctx.audit(user, 'payment.receive', 'sale', saleId, { payment: id, method: b.method, amount: amt }, ip);
      return detail(saleId);
    });
  }
  function verifyPayment(user, id, ip) {
    const p = get('payments', id); if (!p) fail('Payment not found', 404);
    if (!['eft', 'online'].includes(p.method)) fail('Only EFT and online payments need verification');
    if (p.verified_at) fail('Already verified');
    if (p.user_id === user.id && user.role !== 'owner') fail('Someone other than the person who captured it must verify this payment', 403);
    db.prepare('UPDATE payments SET verified_at=?, verified_by=? WHERE id=?').run(now(), user.id, id);
    ctx.audit(user, 'payment.verify', 'payment', id, { amount: p.amount_cents, reference: p.reference }, ip);
  }

  // Runs only from an approved request.
  function reverse(ap, approver, ip) {
    const pl = JSON.parse(ap.payload), s = detail(pl.sale_id), session = ctx.needSession(s.branch_id);
    if (s.status === 'cancelled') fail('This sale is already cancelled');
    const by = { ...approver, id: ap.requested_by };
    const add = (method, amount, kind) => amount && db.prepare('INSERT INTO payments(sale_id,session_id,biz_date,user_id,kind,method,amount_cents,reference,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(s.id, session.id, session.biz_date, by.id, kind, method, -amount, `Approval ${ap.id}`, now());
    const refundRow = (amount, method) => db.prepare('INSERT INTO refunds(sale_id,session_id,biz_date,amount_cents,method,reason,approval_id,requested_by,approved_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(s.id, session.id, session.biz_date, amount, method, ap.reason, ap.id, ap.requested_by, approver.id, now());
    if (ap.type === 'cancel') {
      const net = {}; for (const p of s.payments) net[p.method] = (net[p.method] || 0) + p.amount_cents;
      if (s.refunded_cents) fail('This sale has refunds, so it cannot be cancelled. Refund the rest instead.');
      for (const [m, n] of Object.entries(net)) add(m, n, 'reversal');
      if (s.session_id === session.id) db.prepare("UPDATE sales SET status='cancelled', cancelled_at=?, cancelled_by=?, cancel_reason=? WHERE id=?").run(now(), approver.id, ap.reason, s.id);
      else refundRow(s.total_cents, 'cancelled later'); // earlier days stay as reported; the reversal counts today
      if (pl.restock) for (const m of db.prepare("SELECT * FROM stock_moves WHERE sale_id=? AND kind='sale'").all(s.id)) ctx.stock.move(by, m.stock_id, 'return', -m.qty, { sale_id: s.id, note: `Returned from ${s.sale_no}`, approval_id: ap.id });
    } else {
      const amt = pl.amount_cents;
      if (amt > s.total_cents - s.refunded_cents) fail('Refund is more than the remaining value of the sale');
      if (pl.method !== 'credit' && amt > s.paid_cents) fail('Refund is more than the customer has paid');
      if (pl.method === 'credit' && amt > s.balance_cents) fail('A credit note cannot be more than the amount owing');
      refundRow(amt, pl.method); if (pl.method !== 'credit') add(pl.method, amt, 'refund');
    }
    ctx.audit(approver, ap.type === 'cancel' ? 'sale.cancel' : 'sale.refund', 'sale', s.id, { sale_no: s.sale_no, approval: ap.id, requested_by: ap.requested_by, amount: pl.amount_cents ?? s.total_cents, reason: ap.reason }, ip);
    const req = get('users', ap.requested_by);
    pattern(req, ap.type, "SELECT COUNT(*) n FROM approvals WHERE requested_by=? AND substr(datetime(requested_at,'+2 hours'),1,10)=? AND type='" + ap.type + "'", ap.type === 'cancel' ? 'flag_cancellations' : 'flag_refunds', ap.type === 'cancel' ? 'cancellation requests' : 'refund requests');
  }
  function pattern(u, key, sql, setting, words) {
    const lim = ctx.set(setting), n = db.prepare(sql).get(u.id, ctx.today()).n;
    if (lim > 0 && n >= lim) ctx.raise({ type: 'unusual_pattern', severity: 'warning', branch_id: u.branch_id, title: `${u.name}: ${n} ${words} today`, detail: `The alert threshold is ${lim}.`, user_id: u.id, ref_type: 'user', ref_id: u.id, dedupe: `pat:${key}:${u.id}:${ctx.today()}` });
  }

  return { priceItems, assess, cartKey, checkCart, createSale, insertSale, addPayment, detail, list, mayView, pay, verifyPayment, reverse, nextNo, branchCode, customerOwing, pattern, get, userName, payStatus };
}
