import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';
const LOGO = fileURLToPath(new URL('../public/logo.png', import.meta.url));
import { addDays, bizTime, fail, now, rand, v } from './lib.js';
import { xlsx } from './xlsx.js';

// Column kinds: t text, m money (cents), n number, p percent
export function reportsModule(ctx) {
  const { db } = ctx;
  const all = (q, ...a) => db.prepare(q).all(...a);
  const R = "s.status='completed'";
  const nett = `(SELECT COALESCE(SUM(amount_cents),0) FROM refunds r WHERE r.sale_id=s.id)`;
  const sessions = (b, f, t) => all('SELECT id FROM trading_sessions WHERE (? IS NULL OR branch_id=?) AND biz_date BETWEEN ? AND ? ORDER BY id', b, b, f, t).map(x => ctx.trading.recon(x.id));
  const DEF = {
    sales: ['Daily sales report', (b, f, t) => ({
      cols: [['Date', 't'], ['Sales', 'n'], ['Gross', 'm'], ['Discounts', 'm'], ['Refunds', 'm'], ['Net revenue', 'm'], ['VAT included', 'm'], ['Cash', 'm'], ['Card', 'm'], ['EFT', 'm'], ['Online', 'm']],
      rows: all(`SELECT DISTINCT biz_date d FROM (SELECT biz_date,branch_id FROM sales UNION SELECT p.biz_date,s.branch_id FROM payments p JOIN sales s ON s.id=p.sale_id) WHERE (? IS NULL OR branch_id=?) AND biz_date BETWEEN ? AND ? ORDER BY d`, b, b, f, t).map(({ d }) => {
        const s = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(total_cents),0) g,COALESCE(SUM(discount_cents),0) disc,COALESCE(SUM(vat_cents),0) vat FROM sales s WHERE ${R} AND biz_date=? AND (? IS NULL OR branch_id=?)`).get(d, b, b);
        const r = db.prepare('SELECT COALESCE(SUM(r.amount_cents),0) n,COALESCE(SUM(r.amount_cents*s.vat_rate/(100+s.vat_rate)),0) vat FROM refunds r JOIN sales s ON s.id=r.sale_id WHERE r.biz_date=? AND (? IS NULL OR s.branch_id=?)').get(d, b, b);
        const p = Object.fromEntries(all('SELECT p.method,SUM(p.amount_cents) n FROM payments p JOIN sales s ON s.id=p.sale_id WHERE p.biz_date=? AND (? IS NULL OR s.branch_id=?) GROUP BY p.method', d, b, b).map(x => [x.method, x.n]));
        return [d, s.n, s.g, s.disc, r.n, s.g - r.n, Math.round(s.vat - r.vat), p.cash || 0, p.card || 0, p.eft || 0, p.online || 0];
      }), total: true })],
    cash: ['Daily cash reconciliation report', (b, f, t) => ({
      cols: [['Date', 't'], ['Status', 't'], ['Closed by', 't'], ['Float', 'm'], ['Cash taken', 'm'], ['Added', 'm'], ['Expenses', 'm'], ['Banked in day', 'm'], ['Expected', 'm'], ['Counted', 'm'], ['Difference', 'm'], ['Card', 'm'], ['Yoco batch', 'm'], ['Card diff.', 'm']],
      rows: sessions(b, f, t).map(r => [r.session.biz_date, r.session.status, r.session.closed_name || '', r.cash.float, r.cash.methods.cash, r.cash.adds, r.cash.expenses, r.cash.drops, r.cash.expected, r.cash.counted, r.cash.variance, r.cash.methods.card, r.cash.card_batch, r.cash.card_variance]) })],
    machines: ['Machine production variance report', (b, f, t) => ({
      cols: [['Date', 't'], ['Machine', 't'], ['Counter', 't'], ['Opening', 'n'], ['Closing', 'n'], ['After hours', 'n'], ['Used', 'n'], ['Billable', 'n'], ['Authorised', 'n'], ['Unaccounted', 'n'], ['Variance', 'p'], ['Est. value', 'm'], ['Result', 't']],
      rows: sessions(b, f, t).flatMap(r => r.machines.flatMap(m => [...(m.members?.length > 1 ? m.members.map(x => [r.session.biz_date, x.machine, x.counter, x.open, x.close, x.between, x.usage, null, null, null, null, null, 'Checked together']) : []), [r.session.biz_date, m.machine, m.counter, m.open, m.close, m.between, m.usage, m.billable, m.nonbillable, m.unaccounted, m.pct, m.value_cents, m.waiting ? 'Number needed' : m.usage === null ? 'Open' : m.flag ? 'Investigate' : 'OK']])) })],
    employees: ['Employee performance report', (b, f, t) => ({
      cols: [['Employee', 't'], ['Role', 't'], ['Sales', 'n'], ['Revenue', 'm'], ['Discounted', 'n'], ['Discount value', 'm'], ['Discount requests', 'n'], ['Cancellations', 'n'], ['Refunds', 'n'], ['Jobs finished', 'n'], ['Waste entries', 'n'], ['Drawer opened', 'n'], ['Openings', 'n'], ['Closings', 'n'], ['Net cash diff.', 'm']],
      rows: employees(b, f, t).map(e => [e.name, e.role, e.sales, e.revenue, e.discounted, e.discount_cents, e.discount_requests, e.cancels, e.refunds, e.jobs, e.waste, e.drawer, e.openings, e.closings, e.cash_diff]) })],
    products: ['Product profitability report', (b, f, t) => ({
      cols: [['Category', 't'], ['Product', 't'], ['Quantity', 'n'], ['Revenue excl. VAT', 'm'], ['Material cost', 'm'], ['Est. gross profit', 'm'], ['Margin', 'p']],
      rows: products(b, f, t).map(p => [p.category, p.name, p.qty, p.revenue, p.cost, p.revenue - p.cost, p.revenue ? Math.round((p.revenue - p.cost) / p.revenue * 1000) / 10 : 0]),
      note: 'Revenue is after sale discounts, before refunds. Material cost uses the current stock rules and average cost; products without stock rules show no cost, so their margin is overstated.', total: true, noTotal: [2, 6] })],
    stock: ['Stock variance report', (b, f, t) => ({
      cols: [['Item', 't'], ['Unit', 't'], ['On hand', 'n'], ['Received', 'n'], ['Sold / used', 'n'], ['Wasted', 'n'], ['Adjusted', 'n'], ['Stocktake diff.', 'n'], ['Diff. value', 'm'], ['Stock value', 'm']],
      rows: all('SELECT * FROM stock_items WHERE active=1 ORDER BY category,name').map(i => { const g = Object.fromEntries(all('SELECT kind,SUM(qty) q,SUM(qty*cost_cents) v FROM stock_moves WHERE stock_id=? AND biz_date BETWEEN ? AND ? GROUP BY kind', i.id, f, t).map(x => [x.kind, x])); const q = k => g[k]?.q || 0, r = n => Math.round(n * 1000) / 1000; return [i.name, i.unit, i.qty, r(q('receipt')), r(-(q('sale') + q('production') + q('return'))), r(-q('waste')), r(q('adjustment')), r(q('stocktake')), Math.round((g.adjustment?.v || 0) + (g.stocktake?.v || 0)), Math.round(i.qty * i.cost_cents)]; }) })],
    usage: ['Material usage by machine and job', (b, f, t) => ({
      cols: [['Machine', 't'], ['Job', 't'], ['Item', 't'], ['Unit', 't'], ['Quantity', 'n'], ['Cost', 'm']],
      rows: all("SELECT COALESCE(m.name,'(none)') mn,COALESCE(j.job_no,'Counter sales') jn,i.name,i.unit,ROUND(-SUM(x.qty),3) q,ROUND(-SUM(x.qty*x.cost_cents)) c FROM stock_moves x JOIN stock_items i ON i.id=x.stock_id LEFT JOIN machines m ON m.id=x.machine_id LEFT JOIN jobs j ON j.id=x.job_id WHERE x.kind IN ('sale','production','waste','return') AND x.biz_date BETWEEN ? AND ? GROUP BY 1,2,3 ORDER BY 1,2,3", f, t).map(Object.values), total: true, noTotal: [4] })],
    outstanding: ['Outstanding customer balances', b => ({
      cols: [['Customer', 't'], ['Phone', 't'], ['Transaction', 't'], ['Date', 't'], ['Total', 'm'], ['Paid', 'm'], ['Owing', 'm'], ['Days', 'n']],
      rows: all("SELECT COALESCE(c.name,'-') a,COALESCE(c.phone,'') p,s.sale_no,s.biz_date,s.total_cents,b.paid_cents,b.balance_cents,CAST(julianday(?)-julianday(s.biz_date) AS INT) d FROM sales s JOIN sale_balance b ON b.sale_id=s.id LEFT JOIN customers c ON c.id=s.customer_id WHERE b.balance_cents>0 AND (? IS NULL OR s.branch_id=?) ORDER BY d DESC", ctx.today(), b, b).map(Object.values), total: true, noTotal: [7], anytime: true })],
    waste: ['Wastage report', (b, f, t) => ({
      cols: [['Date', 't'], ['Kind', 't'], ['Item', 't'], ['Quantity', 'n'], ['Est. cost', 'm'], ['Reason', 't'], ['Employee', 't'], ['Status', 't']],
      rows: [...all("SELECT x.biz_date d,'Material' k,i.name||' ('||i.unit||')' n,-x.qty q,ROUND(-x.qty*x.cost_cents) c,x.note r,u.name un,'recorded' st FROM stock_moves x JOIN stock_items i ON i.id=x.stock_id JOIN users u ON u.id=x.user_id WHERE x.kind='waste' AND x.biz_date BETWEEN ? AND ?", f, t),
        ...all("SELECT s.biz_date d,p.kind||' print' k,m.name||' – '||c.name n,p.units q,NULL c,p.reason r,u.name un,p.status st FROM production_logs p JOIN trading_sessions s ON s.id=p.session_id JOIN counters c ON c.id=p.counter_id JOIN machines m ON m.id=c.machine_id JOIN users u ON u.id=p.user_id WHERE p.kind<>'job' AND (? IS NULL OR s.branch_id=?) AND s.biz_date BETWEEN ? AND ?", b, b, f, t)].sort((x, y) => x.d < y.d ? -1 : 1).map(Object.values) })],
    refunds: ['Refund and cancellation report', (b, f, t) => ({
      cols: [['Requested', 't'], ['Type', 't'], ['Details', 't'], ['Amount', 'm'], ['Reason', 't'], ['Requested by', 't'], ['Decision', 't'], ['Decided by', 't']],
      rows: all("SELECT datetime(a.requested_at,'+2 hours') d,a.type,a.summary,a.amount_cents,a.reason,r.name rn,CASE a.status WHEN 'used' THEN 'approved' ELSE a.status END st,COALESCE(d.name,'') dn FROM approvals a JOIN users r ON r.id=a.requested_by LEFT JOIN users d ON d.id=a.decided_by WHERE a.type IN ('refund','cancel') AND (? IS NULL OR a.branch_id=?) AND date(a.requested_at,'+2 hours') BETWEEN ? AND ? ORDER BY a.id", b, b, f, t).map(Object.values) })],
    management: ['Monthly management report', (b, f, t) => {
      const months = [...new Set(all('SELECT DISTINCT substr(biz_date,1,7) m FROM trading_sessions WHERE biz_date BETWEEN ? AND ? ORDER BY 1', f, t).map(x => x.m))];
      return { cols: [['Month', 't'], ['Sales', 'n'], ['Net revenue', 'm'], ['Material cost', 'm'], ['Est. gross profit', 'm'], ['Cash expenses', 'm'], ['Net cash diff.', 'm'], ['Unaccounted prints value', 'm'], ['Refunds', 'm'], ['Cancelled sales', 'n']],
        rows: months.map(m => { const a = m + '-01' < f ? f : m + '-01', z = m + '-31' > t ? t : m + '-31', s = summary(b, a, z), ss = sessions(b, a, z); return [m, s.count, s.revenue, s.cost, s.revenue_ex - s.cost, ss.reduce((x, r) => x + r.cash.expenses, 0), ss.reduce((x, r) => x + (r.cash.variance || 0), 0), ss.reduce((x, r) => x + r.machines.reduce((y, k) => y + Math.max(0, k.value_cents || 0), 0), 0), s.refunds, s.cancelled]; }),
        note: 'Gross profit is an estimate: revenue excluding VAT less recorded material cost. Salaries, rent and overheads are not included.' };
    }],
    audit: ['Complete transaction audit report', (b, f, t) => ({
      cols: [['No.', 'n'], ['Date and time', 't'], ['User', 't'], ['Action', 't'], ['Record', 't'], ['Details', 't'], ['IP address', 't']],
      rows: all("SELECT id,datetime(at,'+2 hours'),COALESCE(username,'-'),action,COALESCE(entity,'')||COALESCE(' '||entity_id,''),COALESCE(data,'') ,COALESCE(ip,'') FROM audit_log WHERE date(at,'+2 hours') BETWEEN ? AND ? ORDER BY id LIMIT 20000", f, t).map(Object.values) })],
  };

  function summary(b, f, t) {
    const s = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(total_cents),0) g,COALESCE(SUM(vat_cents),0) v FROM sales s WHERE ${R} AND (? IS NULL OR branch_id=?) AND biz_date BETWEEN ? AND ?`).get(b, b, f, t);
    const r = db.prepare('SELECT COALESCE(SUM(r.amount_cents),0) n,COALESCE(SUM(r.amount_cents*s.vat_rate/(100+s.vat_rate)),0) v FROM refunds r JOIN sales s ON s.id=r.sale_id WHERE (? IS NULL OR s.branch_id=?) AND r.biz_date BETWEEN ? AND ?').get(b, b, f, t);
    const cost = Math.round(db.prepare("SELECT COALESCE(-SUM(qty*cost_cents),0) n FROM stock_moves WHERE kind IN ('sale','production','waste','return') AND biz_date BETWEEN ? AND ?").get(f, t).n);
    const cancelled = db.prepare("SELECT COUNT(*) n FROM sales WHERE status='cancelled' AND (? IS NULL OR branch_id=?) AND biz_date BETWEEN ? AND ?").get(b, b, f, t).n;
    const revenue = s.g - r.n;
    return { count: s.n, gross: s.g, refunds: r.n, revenue, revenue_ex: Math.round(revenue - s.v + r.v), cost, cancelled };
  }
  function employees(b, f, t) {
    const n = (q, ...a) => db.prepare(q).get(...a).n || 0, d = "date(requested_at,'+2 hours')";
    return all('SELECT * FROM users WHERE (? IS NULL OR branch_id=?) ORDER BY name', b, b).map(u => {
      const s = db.prepare(`SELECT COUNT(*) n,COALESCE(SUM(total_cents-${nett}),0) g,COALESCE(SUM(discount_cents>0 OR EXISTS(SELECT 1 FROM sale_items i WHERE i.sale_id=s.id AND i.unit_cents<i.list_cents)),0) c,
        COALESCE(SUM(discount_cents+(SELECT COALESCE(SUM(MAX(0,ROUND(i.qty*(COALESCE(i.list_cents,i.unit_cents)-i.unit_cents)))),0) FROM (SELECT * FROM sale_items) i WHERE i.sale_id=s.id)),0) dv FROM sales s WHERE ${R} AND user_id=? AND biz_date BETWEEN ? AND ?`).get(u.id, f, t);
      const closed = all('SELECT id FROM trading_sessions WHERE closed_by=? AND biz_date BETWEEN ? AND ?', u.id, f, t);
      return { id: u.id, name: u.name, role: u.role, active: u.active, sales: s.n, revenue: s.g, discounted: s.c, discount_cents: s.dv,
        discount_requests: n(`SELECT COUNT(*) n FROM approvals WHERE type='discount' AND requested_by=? AND ${d} BETWEEN ? AND ?`, u.id, f, t), cancels: n(`SELECT COUNT(*) n FROM approvals WHERE type='cancel' AND status='used' AND requested_by=? AND ${d} BETWEEN ? AND ?`, u.id, f, t), refunds: n(`SELECT COUNT(*) n FROM approvals WHERE type='refund' AND status='used' AND requested_by=? AND ${d} BETWEEN ? AND ?`, u.id, f, t),
        jobs: n("SELECT COUNT(DISTINCT job_id) n FROM job_events WHERE user_id=? AND to_status='ready_for_collection' AND date(created_at,'+2 hours') BETWEEN ? AND ?", u.id, f, t),
        waste: n("SELECT COUNT(*) n FROM stock_moves WHERE kind='waste' AND user_id=? AND biz_date BETWEEN ? AND ?", u.id, f, t) + n("SELECT COUNT(*) n FROM production_logs WHERE kind IN ('damaged','reprint','test') AND user_id=? AND date(created_at,'+2 hours') BETWEEN ? AND ?", u.id, f, t),
        drawer: n("SELECT COUNT(*) n FROM drawer_events WHERE user_id=? AND date(created_at,'+2 hours') BETWEEN ? AND ?", u.id, f, t),
        openings: n('SELECT COUNT(*) n FROM trading_sessions WHERE opened_by=? AND biz_date BETWEEN ? AND ?', u.id, f, t), closings: closed.length, cash_diff: closed.reduce((a, x) => a + (ctx.trading.recon(x.id).cash.variance || 0), 0) };
    }).filter(e => e.active || e.sales || e.closings);
  }
  function products(b, f, t) {
    return all(`SELECT i.product_id id,i.category,i.name,ROUND(SUM(i.qty),3) qty,ROUND(SUM(i.line_cents*(CASE WHEN s.subtotal_cents>0 THEN s.total_cents*1.0/s.subtotal_cents ELSE 0 END)*100/(100+s.vat_rate))) revenue,ROUND(SUM(i.line_cents*(CASE WHEN s.subtotal_cents>0 THEN s.total_cents*1.0/s.subtotal_cents ELSE 0 END))) incl,
      ROUND(SUM(i.qty)*COALESCE((SELECT SUM(r.qty_per_unit*k.cost_cents) FROM stock_rules r JOIN stock_items k ON k.id=r.stock_id WHERE r.product_id=i.product_id),0)) cost FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE ${R} AND (? IS NULL OR s.branch_id=?) AND s.biz_date BETWEEN ? AND ? GROUP BY i.product_id ORDER BY revenue DESC`, b, b, f, t);
  }

  function dashboard(b, day) {
    const from = { day, week: addDays(day, -((new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7)), month: day.slice(0, 8) + '01', year: day.slice(0, 5) + '01-01' };
    const periods = Object.fromEntries(Object.entries(from).map(([k, f]) => [k, { from: f, ...summary(b, f, day) }]));
    const methods = { cash: 0, card: 0, eft: 0, online: 0 };
    for (const m of all('SELECT p.method,SUM(p.amount_cents) n FROM payments p JOIN sales s ON s.id=p.sale_id WHERE p.biz_date=? AND (? IS NULL OR s.branch_id=?) GROUP BY 1', day, b, b)) methods[m.method] = m.n;
    const start = addDays(day, -13), by = Object.fromEntries(all(`SELECT biz_date d,SUM(total_cents) n FROM sales s WHERE ${R} AND (? IS NULL OR branch_id=?) AND biz_date BETWEEN ? AND ? GROUP BY 1`, b, b, start, day).map(x => [x.d, x.n])), rf = Object.fromEntries(all('SELECT r.biz_date d,SUM(r.amount_cents) n FROM refunds r JOIN sales s ON s.id=r.sale_id WHERE (? IS NULL OR s.branch_id=?) AND r.biz_date BETWEEN ? AND ? GROUP BY 1', b, b, start, day).map(x => [x.d, x.n]));
    const trend = Array.from({ length: 14 }, (_, i) => { const d = addDays(start, i); return { date: d, cents: (by[d] || 0) - (rf[d] || 0) }; });
    const latest = all('SELECT id,biz_date,status FROM trading_sessions WHERE (? IS NULL OR branch_id=?) AND biz_date<=? ORDER BY id DESC LIMIT 8', b, b, day).map(x => { const r = ctx.trading.recon(x.id); return { ...x, cash_variance: r.cash.variance, card_variance: r.cash.card_variance, machines: r.machines, closed_name: r.session.closed_name }; });
    const one = (q, ...a) => db.prepare(q).get(...a);
    return {
      day, at: bizTime(), periods, methods, trend, sessions: latest,
      employees: employees(b, day, day).filter(e => e.sales).sort((x, y) => y.revenue - x.revenue), products: products(b, day, day),
      outstanding: one('SELECT COALESCE(SUM(b.balance_cents),0) cents,COUNT(*) n FROM sale_balance b JOIN sales s ON s.id=b.sale_id WHERE b.balance_cents>0 AND (? IS NULL OR s.branch_id=?)', b, b),
      jobs: all("SELECT status,COUNT(*) n FROM jobs WHERE status NOT IN ('collected','completed','cancelled') AND (? IS NULL OR branch_id=?) GROUP BY status", b, b),
      low_stock: all('SELECT id,name,qty,unit,reorder_level FROM stock_items WHERE active=1 AND reorder_level>0 AND qty<=reorder_level ORDER BY qty/reorder_level'),
      approvals: one("SELECT COUNT(*) n FROM approvals WHERE status='pending' AND (? IS NULL OR branch_id=?)", b, b).n, exceptions: all("SELECT id,type,severity,title,created_at FROM exceptions WHERE status<>'resolved' ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,id DESC LIMIT 6"), exceptions_open: one("SELECT COUNT(*) n FROM exceptions WHERE status<>'resolved'").n,
      eft_unverified: one("SELECT COUNT(*) n FROM payments WHERE method IN ('eft','online') AND amount_cents>0 AND verified_at IS NULL").n,
    };
  }

  function build(key, branch, from, to) {
    const d = DEF[key]; if (!d) fail('Report not found', 404);
    const f = v.date(from, 'From'), t = v.date(to, 'To'); if (f > t) fail('The start date is after the end date');
    const r = d[1](branch, f, t);
    if (r.total && r.rows.length) r.totals = r.cols.map(([, k], i) => i === 0 ? 'Total' : (k === 'm' || k === 'n') && !r.noTotal?.includes(i) ? r.rows.reduce((a, x) => a + (x[i] || 0), 0) : '');
    return { key, title: d[0], from: f, to: t, period: r.anytime ? `As at ${ctx.today()}` : f === t ? f : `${f} to ${t}`, ...r };
  }
  const fmt = (x, k) => x === null || x === undefined || x === '' ? '' : k === 'm' ? rand(x) : k === 'p' ? `${Math.round(x * 10) / 10}%` : k === 'n' ? String(Math.round(x * 1000) / 1000) : String(x);
  const toXlsx = r => xlsx(r.title, [[`${ctx.set('business_name')}: ${r.title}`], [`${r.period}. Produced ${ctx.today()} ${bizTime()}`], ...(r.note ? [[r.note]] : []), []], r.cols, [...r.rows, ...(r.totals ? [r.totals] : [])], !!r.totals);
  function toPdf(r) {
    const wide = r.cols.length > 7, doc = new PDFDocument({ size: 'A4', layout: wide ? 'landscape' : 'portrait', margin: 36, bufferPages: true, info: { Title: r.title } });
    const L = 36, W = doc.page.width - 72, fs = r.cols.length > 12 ? 6.5 : wide ? 7.5 : 8.5, data = r.rows.slice(0, 5000);
    const need = r.cols.map(([h, k], i) => { doc.font('Helvetica').fontSize(fs); let w = doc.font('Helvetica-Bold').widthOfString(h.split(' ').sort((a, b) => b.length - a.length)[0]); doc.font('Helvetica'); for (const x of [...data.slice(0, 300), ...(r.totals ? [r.totals] : [])]) w = Math.max(w, Math.min(k === 't' ? 170 : 90, doc.widthOfString(fmt(x[i], k)))); return w + 9; });
    const sum = need.reduce((a, b) => a + b, 0), ws = need.map(w => w * W / sum);
    doc.image(LOGO, L + W - 118, 16, { width: 118 }); doc.rect(0, 0, doc.page.width, 6).fill('#0b5fd9'); doc.fillColor('#0b0f14').font('Helvetica-Bold').fontSize(15).text(ctx.set('business_name'), L, 24, { lineBreak: false }).fontSize(11).text(r.title, L, 43);
    doc.font('Helvetica').fontSize(8.5).fillColor('#52606d').text(`${r.period}  |  Produced ${ctx.today()} ${bizTime()}${ctx.cfg.demo ? '  |  DEMONSTRATION DATA' : ''}`, L, 58);
    let y = 78;
    if (r.note) { doc.fontSize(8).text(r.note, L, y, { width: W }); y = doc.y + 8; }
    const row = (vals, bold, head) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs);
      const txt = vals.map((x, i) => head ? x : fmt(x, x === 'Total' ? 't' : r.cols[i][1]));
      const h = Math.min(120, Math.max(...txt.map((s, i) => doc.heightOfString(s || ' ', { width: ws[i] - 6 })))) + 6;
      if (y + h > doc.page.height - 48) { doc.addPage(); y = 36; if (!head) row(r.cols.map(c => c[0]), true, true); doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs); }
      if (head) doc.rect(L, y, W, h).fill('#0b0f14'); else if (bold) doc.rect(L, y, W, h).fill('#e8f0fd');
      let x = L; txt.forEach((s, i) => { doc.fillColor(head ? '#ffffff' : '#0b0f14').text(s, x + 3, y + 3, { width: ws[i] - 6, height: h - 5, align: r.cols[i][1] === 't' ? 'left' : 'right' }); x += ws[i]; });
      y += h; if (!head) doc.moveTo(L, y).lineTo(L + W, y).lineWidth(0.4).stroke('#d5dbe1');
    };
    row(r.cols.map(c => c[0]), true, true);
    if (!data.length) doc.font('Helvetica').fontSize(9).fillColor('#52606d').text('Nothing recorded in this period.', L, y + 8);
    data.forEach(x => row(x)); if (r.totals) row(r.totals, true);
    if (r.rows.length > data.length) doc.fontSize(8).fillColor('#a11').text(`Showing the first ${data.length} of ${r.rows.length} rows. Use the Excel version for the full list.`, L, y + 6);
    const pg = doc.bufferedPageRange(); for (let i = 0; i < pg.count; i++) { doc.switchToPage(i); doc.page.margins.bottom = 0; doc.font('Helvetica').fontSize(7.5).fillColor('#52606d').text(`Confidential  |  Page ${i + 1} of ${pg.count}`, L, doc.page.height - 28, { width: W, align: 'right', lineBreak: false }); }
    doc.end(); return doc;
  }
  return { build, toXlsx, toPdf, dashboard, list: Object.entries(DEF).map(([key, [title]]) => ({ key, title })) };
}
