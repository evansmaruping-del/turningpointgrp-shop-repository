import { can } from './auth.js';
import { fail, now, r3, rand, token, v } from './lib.js';

export const FLOW = ['enquiry', 'quotation', 'awaiting_deposit', 'artwork', 'customer_approval', 'ready_for_production', 'in_production', 'quality_control', 'ready_for_collection', 'collected', 'completed'];
const EXTRA = { quality_control: ['in_production'], customer_approval: ['artwork'], ready_for_production: ['artwork'], quotation: ['enquiry'] };
const WHO = { // which permission moves a job INTO each status
  quotation: 'job.create', awaiting_deposit: 'job.create', enquiry: 'job.create', artwork: 'job.artwork,job.create', customer_approval: 'job.artwork', ready_for_production: 'job.artwork,job.create',
  in_production: 'job.produce', quality_control: 'job.produce', ready_for_collection: 'job.produce', collected: 'job.create', completed: 'job.create',
};
const nice = s => s.replaceAll('_', ' ');

export function jobsModule(ctx) {
  const { db } = ctx;
  const raw = id => db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  const money = u => can(u, 'payment');
  const event = (job, user, kind, x = {}) => db.prepare('INSERT INTO job_events(job_id,user_id,kind,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)').run(job, user.id, kind, x.from ?? null, x.to ?? null, x.note ?? null, now());
  function access(user, j) {
    if (!j || (j.branch_id !== user.branch_id && user.role !== 'owner')) fail('Job not found', 404);
    if (user.role === 'designer' && j.assigned_to !== user.id) ctx.block('This job is not assigned to you', () => ctx.audit(user, 'access.denied', 'job', j.id));
    return j;
  }
  function expectedUnits(jobId, counterId) {
    return db.prepare('SELECT COALESCE(SUM(i.qty*pc.units_per_qty),0) n FROM job_items i JOIN product_counters pc ON pc.product_id=i.product_id WHERE i.job_id=? AND pc.counter_id=?').get(jobId, counterId).n;
  }
  function writeItems(user, id, b, approval_id) {
    const lines = ctx.sales.priceItems(b.items, { job: true }), disc = v.cents(b.discount_cents ?? 0, 'Discount');
    const a = ctx.sales.checkCart(user, lines, disc, approval_id, 'job');
    db.prepare('DELETE FROM job_items WHERE job_id=?').run(id);
    for (const l of lines) db.prepare('INSERT INTO job_items(job_id,product_id,description,qty,unit_cents) VALUES(?,?,?,?,?)').run(id, l.p.id, l.description, l.qty, l.unit);
    db.prepare('UPDATE jobs SET discount_cents=?, total_cents=? WHERE id=?').run(disc, a.subtotal - disc, id);
  }
  function fields(b) {
    return {
      title: v.str(b.title, 'Job title', { max: 120 }), specs: v.str(b.specs, 'Specifications', { opt: true, max: 3000 }), measurements: v.str(b.measurements, 'Measurements', { opt: true }), materials: v.str(b.materials, 'Materials', { opt: true, max: 1000 }),
      assigned_to: v.id(b.assigned_to, 'Employee', { opt: true }), machine_id: v.id(b.machine_id, 'Machine', { opt: true }), due_date: v.date(b.due_date, 'Collection date', { opt: true }),
    };
  }
  function create(user, b, ip) {
    return ctx.tx(() => {
      const f = fields(b), c = v.id(b.customer_id, 'Customer');
      if (!db.prepare('SELECT 1 FROM customers WHERE id=? AND anonymised_at IS NULL').get(c)) fail('Customer not found');
      const no = ctx.sales.nextNo('JOB', 'jobs', 'job_no', ctx.today());
      const id = db.prepare('INSERT INTO jobs(branch_id,job_no,token,customer_id,title,specs,measurements,materials,assigned_to,machine_id,due_date,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(user.branch_id, no, token(12), c, f.title, f.specs, f.measurements, f.materials, f.assigned_to, f.machine_id, f.due_date, user.id, now()).lastInsertRowid;
      if (b.items?.length) writeItems(user, id, b, b.approval_id);
      event(id, user, 'created'); ctx.audit(user, 'job.create', 'job', id, { job_no: no, total: raw(id).total_cents }, ip);
      return detail(user, id);
    });
  }
  function update(user, id, b, ip) {
    return ctx.tx(() => {
      const j = access(user, raw(id)), f = fields(b);
      if (['collected', 'completed', 'cancelled'].includes(j.status)) fail('This job is finished and cannot be edited');
      db.prepare('UPDATE jobs SET title=@title,specs=@specs,measurements=@measurements,materials=@materials,assigned_to=@assigned_to,machine_id=@machine_id,due_date=@due_date WHERE id=@id').run({ ...f, id });
      if (b.items) { if (j.sale_id) fail('The order is confirmed, so items and prices are fixed. Create another job for extra work, or request a refund.'); writeItems(user, id, b, b.approval_id); }
      const after = raw(id), diff = {}; for (const k of Object.keys(j)) if (j[k] !== after[k]) diff[k] = [j[k], after[k]];
      event(id, user, 'edited', { note: Object.keys(diff).join(', ') }); ctx.audit(user, 'job.edit', 'job', id, diff, ip);
      return detail(user, id);
    });
  }
  // Confirming an order turns the quote into a recorded sale, so money owed is visible from that moment.
  function confirm(user, j, ip) {
    const items = db.prepare('SELECT * FROM job_items WHERE job_id=?').all(j.id);
    if (!items.length) fail('Add at least one priced item before confirming the order');
    const session = ctx.needSession(user.branch_id);
    const lines = ctx.sales.priceItems(items.map(i => ({ product_id: i.product_id, qty: i.qty, unit_cents: i.unit_cents, description: i.description })), { job: true });
    const subtotal = lines.reduce((a, l) => a + l.line, 0);
    const s = ctx.sales.insertSale({ user, session, cref: 'job-' + j.token, customer: { id: j.customer_id }, job_id: j.id, lines, chk: { subtotal, approval: null }, discount: j.discount_cents, total: subtotal - j.discount_cents, occurred: now() });
    db.prepare('UPDATE jobs SET sale_id=? WHERE id=?').run(s.id, j.id);
    ctx.audit(user, 'sale.create', 'sale', s.id, { sale_no: s.sale_no, job: j.job_no, total: s.total_cents }, ip);
    return s.id;
  }
  function move(user, id, b, ip) {
    return ctx.tx(() => {
      const j = access(user, raw(id)), to = v.one(b.to, [...FLOW, 'cancelled'], 'Status'), from = j.status, note = v.str(b.note, 'Note', { opt: true });
      if (to === 'cancelled') {
        if (!can(user, 'job.create')) fail('Not allowed', 403);
        if (j.sale_id) fail('This order is confirmed. Request a cancellation from its transaction instead.');
        if (!note) fail('Give a reason for cancelling');
      } else {
        const i = FLOW.indexOf(from), next = FLOW[i + 1];
        if (i < 0 || (to !== next && !EXTRA[from]?.includes(to))) fail(`A job that is "${nice(from)}" cannot move to "${nice(to)}"`);
        if (!WHO[to].split(',').some(p => can(user, p))) fail('Your role cannot make this change', 403);
        const forced = b.override === true;
        if (forced && (!can(user, 'approve') || !note)) fail('Only a manager can override this step, with a reason', 403);
        if (to === 'quotation' && !db.prepare('SELECT 1 FROM job_items WHERE job_id=?').get(id)) fail('Add priced items first');
        if (to === 'awaiting_deposit') confirm(user, j, ip);
        if (from === 'awaiting_deposit' && !forced) {
          const s = ctx.sales.detail(j.sale_id), min = Math.ceil(s.total_cents * ctx.set('deposit_min_pct') / 100);
          if (s.total_cents > 0 && (s.paid_cents <= 0 || s.paid_cents < min)) fail(`A deposit${min ? ` of at least ${rand(min)}` : ''} is needed before artwork starts`, 409, 'deposit');
        }
        if (to === 'ready_for_production' && !j.approved_by_customer_at) {
          if (!b.customer_approved && !forced) fail('Confirm that the customer approved the artwork');
          db.prepare('UPDATE jobs SET approved_by_customer_at=? WHERE id=?').run(now(), id);
        }
        if (to === 'artwork') db.prepare('UPDATE jobs SET approved_by_customer_at=NULL WHERE id=?').run(id);
        if (to === 'in_production') {
          if (b.card_token !== j.token) fail('Scan or open the job card before starting production');
          if (!j.machine_id) fail('Assign a machine to the job first');
          if (!j.stock_done) { for (const it of db.prepare('SELECT * FROM job_items WHERE job_id=?').all(id)) ctx.stock.consume(user, it.product_id, it.qty, { kind: 'production', job_id: id, machine_id: j.machine_id }); db.prepare('UPDATE jobs SET stock_done=1 WHERE id=?').run(id); }
          const s = ctx.sales.detail(j.sale_id);
          if (s.total_cents > 0 && s.paid_cents <= 0) ctx.raise({ type: 'unpaid_production', severity: 'warning', branch_id: j.branch_id, title: `${j.job_no} went into production with nothing paid`, detail: `${rand(s.balance_cents)} owing.`, ref_type: 'job', ref_id: id, user_id: user.id, dedupe: `up:${id}` });
        }
        if (to === 'collected') {
          const bal = ctx.sales.detail(j.sale_id).balance_cents;
          if (bal > 0 && !j.release_approval_id) ctx.block(`${rand(bal)} is still owing. Take payment, or request approval to release the job.`, () => ctx.audit(user, 'job.release_blocked', 'job', id, { balance: bal }, ip), 409, 'unpaid');
        }
        if (to === 'completed') db.prepare('UPDATE jobs SET completed_at=? WHERE id=?').run(now(), id);
      }
      db.prepare('UPDATE jobs SET status=? WHERE id=?').run(to, id);
      event(id, user, 'status', { from, to, note: (b.override ? 'Override: ' : '') + (note || '') || null });
      ctx.audit(user, 'job.status', 'job', id, { job_no: j.job_no, from, to, note, override: b.override || undefined }, ip);
      return detail(user, id);
    });
  }
  function detail(user, id) {
    const j = access(user, db.prepare(`SELECT j.*, c.name customer_name, c.phone customer_phone, c.email customer_email, c.company, u.name assigned_name, m.name machine, cr.name created_name FROM jobs j JOIN customers c ON c.id=j.customer_id LEFT JOIN users u ON u.id=j.assigned_to LEFT JOIN machines m ON m.id=j.machine_id JOIN users cr ON cr.id=j.created_by WHERE j.id=?`).get(id));
    j.items = db.prepare('SELECT i.*, p.name, p.unit FROM job_items i JOIN products p ON p.id=i.product_id WHERE job_id=?').all(id);
    j.files = db.prepare('SELECT f.id,f.token,f.name,f.mime,f.size,u.name user_name,f.created_at FROM job_files jf JOIN files f ON f.id=jf.file_id JOIN users u ON u.id=f.user_id WHERE job_id=?').all(id);
    j.events = db.prepare('SELECT e.*,u.name user_name FROM job_events e JOIN users u ON u.id=e.user_id WHERE job_id=? ORDER BY e.id').all(id);
    j.production = db.prepare("SELECT p.units,p.kind,p.status,p.created_at,u.name user_name,c.name counter,c.unit,m.name machine FROM production_logs p JOIN users u ON u.id=p.user_id JOIN counters c ON c.id=p.counter_id JOIN machines m ON m.id=c.machine_id WHERE job_id=? ORDER BY p.id").all(id);
    j.expected = db.prepare('SELECT c.id counter_id,c.name counter,c.unit,m.name machine,SUM(i.qty*pc.units_per_qty) units FROM job_items i JOIN product_counters pc ON pc.product_id=i.product_id JOIN counters c ON c.id=pc.counter_id JOIN machines m ON m.id=c.machine_id WHERE i.job_id=? AND (? IS NULL OR m.id=?) GROUP BY c.id').all(id, j.machine_id, j.machine_id).map(e => ({ ...e, units: r3(e.units) }));
    j.moves = [FLOW[FLOW.indexOf(j.status) + 1], ...(EXTRA[j.status] || [])].filter(t => t && j.status !== 'cancelled' && WHO[t].split(',').some(p => can(user, p)));
    if (j.sale_id) { const s = ctx.sales.detail(j.sale_id); Object.assign(j, { sale_no: s.sale_no, paid_cents: s.paid_cents, balance_cents: s.balance_cents, pay_status: s.pay_status }); }
    if (!money(user)) { for (const k of ['total_cents', 'discount_cents', 'paid_cents', 'balance_cents', 'customer_phone', 'customer_email', 'sale_id', 'sale_no']) delete j[k]; j.items.forEach(i => delete i.unit_cents); }
    return j;
  }
  function list(user, q) {
    const w = ['j.branch_id=?'], a = [user.branch_id];
    if (user.role === 'designer') { w.push('j.assigned_to=?'); a.push(user.id); }
    if (q.status === 'active' || !q.status) w.push("j.status NOT IN ('collected','completed','cancelled')"); else if (q.status !== 'all') { w.push('j.status=?'); a.push(String(q.status)); }
    if (q.unpaid) w.push('b.balance_cents>0');
    if (q.customer_id) { w.push('j.customer_id=?'); a.push(Number(q.customer_id)); }
    if (q.q) { const l = `%${String(q.q).slice(0, 60)}%`; w.push('(j.job_no LIKE ? OR j.title LIKE ? OR c.name LIKE ?)'); a.push(l, l, l); }
    return db.prepare(`SELECT j.id,j.job_no,j.title,j.status,j.due_date,j.total_cents,c.name customer_name,u.name assigned_name,m.name machine,b.balance_cents FROM jobs j JOIN customers c ON c.id=j.customer_id LEFT JOIN users u ON u.id=j.assigned_to LEFT JOIN machines m ON m.id=j.machine_id LEFT JOIN sale_balance b ON b.sale_id=j.sale_id WHERE ${w.join(' AND ')} ORDER BY COALESCE(j.due_date,'9999'), j.id DESC LIMIT 300`).all(...a).map(j => { if (!money(user)) { delete j.total_cents; delete j.balance_cents; } return j; });
  }
  function scan(user, t) {
    const j = access(user, db.prepare('SELECT * FROM jobs WHERE token=? OR job_no=?').get(t, t.toUpperCase()));
    event(j.id, user, 'opened'); return { id: j.id };
  }
  function attach(user, id, fileId, ip) {
    const j = access(user, raw(id)), f = db.prepare('SELECT * FROM files WHERE id=?').get(v.id(fileId, 'File'));
    if (!f || f.purpose !== 'artwork' || f.user_id !== user.id) fail('File not found');
    if (['completed', 'cancelled'].includes(j.status)) fail('This job is finished');
    db.prepare('INSERT OR IGNORE INTO job_files VALUES(?,?)').run(id, f.id);
    event(id, user, 'file', { note: f.name }); ctx.audit(user, 'job.file', 'job', id, { file: f.name }, ip);
  }
  function onSaleCancelled(user, saleId) {
    const j = db.prepare('SELECT * FROM jobs WHERE sale_id=?').get(saleId);
    if (j && !['collected', 'completed', 'cancelled'].includes(j.status)) { db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(j.id); event(j.id, user, 'status', { from: j.status, to: 'cancelled', note: 'Order cancelled' }); }
  }
  return { create, update, move, detail, list, scan, attach, expectedUnits, onSaleCancelled };
}
