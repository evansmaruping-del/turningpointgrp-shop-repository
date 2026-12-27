import { fail, now, r3, v } from './lib.js';
export function stockModule(ctx) {
  const { db } = ctx;
  function move(user, stock_id, kind, qty, x = {}) {
    const s = db.prepare('SELECT * FROM stock_items WHERE id=?').get(stock_id); if (!s) fail('Stock item not found');
    const cost = x.cost_cents ?? s.cost_cents, after = r3(s.qty + qty);
    if (kind === 'receipt') { const held = Math.max(0, s.qty); db.prepare('UPDATE stock_items SET cost_cents=? WHERE id=?').run(held + qty > 0 ? (held * s.cost_cents + qty * cost) / (held + qty) : cost, s.id); }
    db.prepare('UPDATE stock_items SET qty=? WHERE id=?').run(after, s.id);
    db.prepare('INSERT INTO stock_moves(stock_id,kind,qty,cost_cents,sale_id,job_id,machine_id,supplier_id,reference,note,user_id,approval_id,biz_date,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(s.id, kind, r3(qty), cost, x.sale_id ?? null, x.job_id ?? null, x.machine_id ?? null, x.supplier_id ?? null, x.reference ?? null, x.note ?? null, user.id, x.approval_id ?? null, ctx.today(), now());
    if (after < 0 && s.qty >= 0) ctx.raise({ type: 'stock_discrepancy', severity: 'warning', title: `${s.name} shows negative stock`, detail: `Recorded stock is ${after} ${s.unit}. A receipt may be missing or the count is wrong.`, ref_type: 'stock', ref_id: s.id, user_id: user.id, dedupe: `neg:${s.id}:${ctx.today()}` });
    else if (qty < 0 && s.reorder_level > 0 && after <= s.reorder_level && s.qty > s.reorder_level) ctx.raise({ type: 'low_stock', severity: 'info', title: `Low stock: ${s.name}`, detail: `${after} ${s.unit} left; reorder level is ${s.reorder_level}.`, ref_type: 'stock', ref_id: s.id, dedupe: `low:${s.id}:${ctx.today()}` });
  }
  const consume = (user, product_id, qty, x) => { for (const r of db.prepare('SELECT * FROM stock_rules WHERE product_id=?').all(product_id)) move(user, r.stock_id, x.kind, -r.qty_per_unit * qty, x); };
  function receive(user, b, ip) {
    return ctx.tx(() => {
      const id = v.id(b.stock_id, 'Stock item'), q = v.num(b.qty, 'Quantity', { min: 0.001 }), c = b.cost_cents == null ? undefined : v.num(b.cost_cents, 'Unit cost');
      move(user, id, 'receipt', q, { cost_cents: c, supplier_id: v.id(b.supplier_id, 'Supplier', { opt: true }), reference: v.str(b.reference, 'Invoice number', { max: 80 }), note: v.str(b.note, 'Note', { opt: true }) });
      ctx.audit(user, 'stock.receive', 'stock', id, { qty: q, cost: c, reference: b.reference }, ip);
    });
  }
  function waste(user, b, ip) {
    return ctx.tx(() => {
      const id = v.id(b.stock_id, 'Stock item'), q = v.num(b.qty, 'Quantity', { min: 0.001 }), note = v.str(b.note, 'Reason', { min: 3 });
      move(user, id, 'waste', -q, { note, machine_id: v.id(b.machine_id, 'Machine', { opt: true }), job_id: v.id(b.job_id, 'Job', { opt: true }) });
      ctx.audit(user, 'stock.waste', 'stock', id, { qty: q, note }, ip);
    });
  }
  // From an approved request: stocktake counts or manual adjustments.
  function applyAdjustment(ap, approver, ip) {
    const pl = JSON.parse(ap.payload);
    for (const l of pl.lines) if (l.delta) move({ id: ap.requested_by }, l.stock_id, pl.kind, l.delta, { note: ap.reason, approval_id: ap.id });
    ctx.audit(approver, 'stock.' + pl.kind, 'approval', ap.id, { lines: pl.lines, requested_by: ap.requested_by }, ip);
  }
  return { move, consume, receive, waste, applyAdjustment };
}
