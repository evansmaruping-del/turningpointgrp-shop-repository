import { can } from './auth.js';
import { fail, now, r3, rand, v } from './lib.js';

export function approvalsModule(ctx) {
  const { db } = ctx;
  const get = id => db.prepare('SELECT * FROM approvals WHERE id=?').get(id);
  const PAST = { refund: 'refund', cancel: 'cancellation', discount: 'discount', expense: 'cash movement', stock: 'stock adjustment', release: 'release of an unpaid job', production: 'non-billable prints' };

  function request(user, x, ip) {
    const id = db.prepare('INSERT INTO approvals(branch_id,type,payload,summary,reason,amount_cents,requested_by,requested_at) VALUES(?,?,?,?,?,?,?,?)').run(user.branch_id, x.type, JSON.stringify(x.payload), x.summary, x.reason, x.amount_cents ?? null, user.id, now()).lastInsertRowid;
    ctx.audit(user, 'approval.request', 'approval', id, { type: x.type, summary: x.summary, reason: x.reason }, ip);
    if (user.role === 'owner') return decide(user, id, { approve: true }, ip);
    if (['refund', 'cancel'].includes(x.type)) ctx.raise({ type: x.type + '_requested', severity: 'warning', branch_id: user.branch_id, title: `${user.name} requested a ${PAST[x.type]}`, detail: `${x.summary}. Reason: ${x.reason}`, ref_type: 'approval', ref_id: id, user_id: user.id });
    return get(id);
  }
  function create(user, b, ip) {
    return ctx.tx(() => {
      const reason = v.str(b.reason, 'Reason', { min: 5, max: 300 }), type = v.one(b.type, ['discount', 'refund', 'cancel', 'expense', 'stock', 'release'], 'Request type');
      const need = p => can(user, p) || fail('You are not allowed to request this', 403);
      let x;
      if (type === 'discount') {
        need('sale');
        const lines = ctx.sales.priceItems(b.items, { job: true }), disc = v.cents(b.discount_cents ?? 0, 'Discount'), a = ctx.sales.assess(user, lines, disc);
        x = { payload: { key: ctx.sales.cartKey(lines, disc), lines: lines.map(l => ({ name: l.p.name, qty: l.qty, list: l.list, unit: l.unit })), discount: disc }, amount_cents: a.off, summary: `${a.off ? `${rand(a.off)} (${a.pct.toFixed(1)}%) off` : 'Price check'}: ${lines.map(l => `${l.p.name} × ${l.qty}${l.list !== null && l.unit !== l.list ? ` at ${rand(l.unit)} instead of ${rand(l.list)}` : l.p.open_price ? ` at a quoted ${rand(l.unit)}` : ''}`).join(', ')}. Customer pays ${rand(a.subtotal - disc)}` };
      } else if (type === 'refund' || type === 'cancel') {
        need('sale');
        const s = ctx.sales.detail(v.id(b.sale_id, 'Sale')); ctx.sales.mayView(user, s);
        if (s.status === 'cancelled') fail('This sale is already cancelled');
        if (db.prepare("SELECT 1 FROM approvals WHERE status='pending' AND type IN ('refund','cancel') AND json_extract(payload,'$.sale_id')=?").get(s.id)) fail('A request for this sale is already waiting');
        if (type === 'cancel') x = { payload: { sale_id: s.id, restock: b.restock === true }, amount_cents: s.total_cents, summary: `Cancel ${s.sale_no} (${rand(s.total_cents)})` };
        else { const amt = v.cents(b.amount_cents, 'Refund amount', { min: 1, max: s.total_cents - s.refunded_cents }), method = v.one(b.method, ['cash', 'card', 'eft', 'online', 'credit'], 'Refund method'); x = { payload: { sale_id: s.id, amount_cents: amt, method }, amount_cents: amt, summary: `Refund ${rand(amt)} by ${method === 'credit' ? 'credit note' : method} on ${s.sale_no}` }; }
      } else if (type === 'expense') {
        need('session'); const s = ctx.needSession(user.branch_id), kind = v.one(b.kind, ['expense', 'drop', 'add'], 'Type'), amt = v.cents(b.amount_cents, 'Amount', { min: 1 });
        x = { payload: { session_id: s.id, kind, amount_cents: amt, photo_id: v.id(b.photo_id, 'Slip', { opt: true }) }, amount_cents: amt, summary: `${{ expense: 'Cash expense', drop: 'Cash removed for banking', add: 'Cash added to till' }[kind]}: ${rand(amt)}` };
      } else if (type === 'stock') {
        need('stock.manage'); const kind = v.one(b.kind, ['adjustment', 'stocktake'], 'Type');
        const lines = v.arr(b.lines, 'Lines').map(l => {
          const s = db.prepare('SELECT * FROM stock_items WHERE id=?').get(v.id(l.stock_id, 'Stock item')) || fail('Stock item not found');
          const delta = kind === 'stocktake' ? r3(v.num(l.counted, `Count of ${s.name}`) - s.qty) : v.num(l.delta, 'Change', { min: -1e9 });
          return { stock_id: s.id, name: s.name, unit: s.unit, system: s.qty, counted: kind === 'stocktake' ? l.counted : r3(s.qty + delta), delta, value: Math.round(delta * s.cost_cents) };
        });
        if (!lines.length) fail('Enter at least one count');
        const val = lines.reduce((a, l) => a + l.value, 0), off = lines.filter(l => l.delta);
        x = { payload: { kind, lines }, amount_cents: val, summary: `${kind === 'stocktake' ? 'Stocktake' : 'Adjustment'}: ${off.length} of ${lines.length} items differ, net value ${rand(val)}${off.length ? '. ' + off.slice(0, 6).map(l => `${l.name} ${l.delta > 0 ? '+' : ''}${l.delta}`).join(', ') : ''}` };
        if (kind === 'stocktake' && off.length) ctx.raise({ type: 'stock_discrepancy', severity: 'warning', branch_id: user.branch_id, title: `Stocktake found ${off.length} difference(s)`, detail: x.summary, user_id: user.id });
      } else {
        need('payment'); const j = db.prepare('SELECT * FROM jobs WHERE id=? AND branch_id=?').get(v.id(b.job_id, 'Job'), user.branch_id) || fail('Job not found');
        const bal = j.sale_id ? ctx.sales.detail(j.sale_id).balance_cents : j.total_cents;
        x = { payload: { job_id: j.id }, amount_cents: bal, summary: `Release ${j.job_no} with ${rand(bal)} unpaid` };
      }
      return request(user, { type, reason, ...x }, ip);
    });
  }
  function decide(user, id, b, ip) {
    return ctx.tx(() => {
      const a = get(id);
      if (!a || (a.branch_id !== user.branch_id && user.role !== 'owner')) fail('Request not found', 404);
      if (!can(user, 'approve')) fail('You are not allowed to approve requests', 403);
      if (a.status !== 'pending') fail('This request was already decided');
      if (a.requested_by === user.id && user.role !== 'owner') ctx.block('You cannot approve your own request. Ask the owner or another manager.', () => ctx.audit(user, 'approval.self_blocked', 'approval', id, {}, ip));
      const yes = b.approve === true, note = v.str(b.note, 'Note', { opt: true });
      db.prepare('UPDATE approvals SET status=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?').run(yes ? 'approved' : 'rejected', user.id, now(), note, id);
      ctx.audit(user, yes ? 'approval.approve' : 'approval.reject', 'approval', id, { type: a.type, summary: a.summary, requested_by: a.requested_by, note }, ip);
      const pl = JSON.parse(a.payload);
      if (a.type === 'production') db.prepare('UPDATE production_logs SET status=?, approved_by=? WHERE id=?').run(yes ? 'approved' : 'rejected', user.id, pl.log_id);
      if (yes && a.type !== 'discount' && a.type !== 'production') {
        if (a.type === 'refund' || a.type === 'cancel') {
          ctx.sales.reverse(a, user, ip);
          if (a.type === 'cancel') ctx.jobs.onSaleCancelled(user, pl.sale_id);
        } else if (a.type === 'expense') {
          db.prepare('INSERT INTO cash_movements(session_id,kind,amount_cents,reason,photo_id,user_id,approved_by,approval_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(pl.session_id, pl.kind, pl.amount_cents, a.reason, pl.photo_id, a.requested_by, user.id, a.id, now());
          ctx.audit(user, 'cash.' + pl.kind, 'session', pl.session_id, { amount: pl.amount_cents, reason: a.reason, requested_by: a.requested_by }, ip);
        } else if (a.type === 'stock') ctx.stock.applyAdjustment(a, user, ip);
        else if (a.type === 'release') db.prepare('UPDATE jobs SET release_approval_id=? WHERE id=?').run(a.id, pl.job_id);
        db.prepare("UPDATE approvals SET status='used' WHERE id=?").run(id);
      }
      return get(id);
    });
  }
  function list(user, status) {
    const own = !can(user, 'approve');
    return db.prepare(`SELECT a.*, r.name requested_name, d.name decided_name FROM approvals a JOIN users r ON r.id=a.requested_by LEFT JOIN users d ON d.id=a.decided_by WHERE a.branch_id=? ${status === 'pending' ? "AND a.status='pending'" : ''} ${own ? 'AND a.requested_by=?' : ''} ORDER BY a.id DESC LIMIT 200`).all(...[user.branch_id, ...(own ? [user.id] : [])]).map(({ payload, ...a }) => ({ ...a, lines: a.type === 'stock' ? JSON.parse(payload).lines : undefined, sale_id: JSON.parse(payload).sale_id }));
  }
  return { request, create, decide, list, get };
}
