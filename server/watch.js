import fs from 'node:fs';
import path from 'node:path';
import { addDays, bizTime, now, rand } from './lib.js';

const mins = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
export function watchModule(ctx) {
  const { db } = ctx;
  // Time-based checks. Each alert carries a dedupe key, so running this often does not repeat alerts.
  function check(at = new Date()) {
    const d = ctx.today(at), t = mins(bizTime(at)), g = ctx.set('grace_minutes');
    const dow = ((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1, trading = String(ctx.set('trading_days')).split(',').map(Number).includes(dow);
    for (const b of db.prepare('SELECT * FROM branches WHERE active=1').all()) {
      const today = db.prepare('SELECT * FROM trading_sessions WHERE branch_id=? AND biz_date=? ORDER BY id DESC').get(b.id, d), open = ctx.session(b.id);
      const o = ctx.set('open_time'), c = ctx.set('close_time');
      if (trading && o && t > mins(o) + g && !today && !(open)) ctx.raise({ type: 'opening_missing', severity: 'high', branch_id: b.id, title: `No opening report for ${d}`, detail: `${b.name} should have opened at ${o}.`, dedupe: `open:${b.id}:${d}` });
      if (open && (open.biz_date < d || (c && t > mins(c) + g))) ctx.raise({ type: 'closing_missing', severity: 'high', branch_id: b.id, title: `Closing report not submitted for ${open.biz_date}`, detail: `${b.name} is still open in the system.`, ref_type: 'session', ref_id: open.id, dedupe: `close:${b.id}:${open.id}` });
    }
    const since = new Date(at.getTime() - ctx.set('unpaid_days') * 864e5).toISOString();
    for (const j of db.prepare(`SELECT j.*, b.balance_cents bal FROM jobs j JOIN sale_balance b ON b.sale_id=j.sale_id WHERE b.balance_cents>0 AND j.status IN ('ready_for_collection','collected','completed') AND (SELECT MAX(created_at) FROM job_events e WHERE e.job_id=j.id AND e.to_status='ready_for_collection')<=?`).all(since))
      ctx.raise({ type: 'job_unpaid', severity: 'warning', branch_id: j.branch_id, title: `${j.job_no} is finished but ${rand(j.bal)} is unpaid`, detail: j.title, ref_type: 'job', ref_id: j.id, dedupe: `unpaid:${j.id}` });
    for (const s of db.prepare("SELECT s.*,u.name uname FROM sales s JOIN users u ON u.id=s.user_id WHERE s.created_at>?").all(new Date(at.getTime() - 9e5).toISOString())) {
      const o = ctx.set('open_time'), c = ctx.set('close_time'), st = mins(bizTime(s.occurred_at));
      if (o && c && (st < mins(o) - 60 || st > mins(c) + 120)) ctx.raise({ type: 'unusual_pattern', severity: 'warning', branch_id: s.branch_id, title: `Sale recorded outside trading hours: ${s.sale_no}`, detail: `${bizTime(s.occurred_at)} by ${s.uname}`, ref_type: 'sale', ref_id: s.id, user_id: s.user_id, dedupe: `hours:${s.id}` });
    }
    const pend = db.prepare("SELECT COUNT(*) n FROM payments WHERE method='eft' AND amount_cents>0 AND verified_at IS NULL AND biz_date<?").get(addDays(d, -1)).n;
    if (pend) ctx.raise({ type: 'eft_unverified', severity: 'warning', title: `${pend} EFT payment(s) not yet checked against the bank`, detail: 'Open Payments to verify and confirm each one.', dedupe: `eft:${d}` });
    db.prepare('DELETE FROM customer_links WHERE expires_at<?').run(now());
  }
  async function backup(force) {
    const dir = ctx.cfg.backupDir; fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = path.join(dir, `tippy-${force ? now().replace(/[:.]/g, '-') : ctx.today()}.db`);
    if (!force && fs.existsSync(name)) return null;
    await db.backup(name + '.tmp'); fs.renameSync(name + '.tmp', name); fs.chmodSync(name, 0o600);
    const old = fs.readdirSync(dir).filter(f => /^tippy-.*\.db$/.test(f)).sort().slice(0, -Math.max(3, ctx.set('backup_keep')));
    for (const f of old) fs.unlinkSync(path.join(dir, f));
    return name;
  }
  // Second copy on another drive or synced folder, refreshed every hour: today's database plus new photos and artwork.
  let copied = 0;
  async function mirror(force) {
    const dir = ctx.cfg.backupCopyDir; if (!dir || (!force && Date.now() - copied < 36e5)) return null;
    const up = path.join(dir, 'uploads'), name = path.join(dir, `tippy-${ctx.today()}.db`); fs.mkdirSync(up, { recursive: true });
    await db.backup(name + '.tmp'); fs.renameSync(name + '.tmp', name);
    if (fs.existsSync(ctx.cfg.uploadDir)) for (const f of fs.readdirSync(ctx.cfg.uploadDir)) { const to = path.join(up, f); if (!fs.existsSync(to)) { fs.copyFileSync(path.join(ctx.cfg.uploadDir, f), to + '.tmp'); fs.renameSync(to + '.tmp', to); } }
    for (const f of fs.readdirSync(dir).filter(f => /^tippy-.*\.db$/.test(f)).sort().slice(0, -Math.max(3, ctx.set('backup_keep')))) fs.unlinkSync(path.join(dir, f));
    copied = Date.now(); return name;
  }
  function start() {
    const run = async () => {
      try { check(); } catch (e) { console.error('check failed:', e.message); }
      try { await backup(false); } catch (e) { console.error('backup failed:', e.message); ctx.raise({ type: 'backup_failed', severity: 'high', title: 'Automatic backup failed', detail: e.message, dedupe: `bk:${ctx.today()}` }); }
      try { await mirror(); } catch (e) { console.error('second copy failed:', e.message); ctx.raise({ type: 'backup_failed', severity: 'high', title: 'The second backup copy failed', detail: `Is the drive connected? ${e.message}`, dedupe: `bk2:${ctx.today()}` }); }
    };
    run(); const a = setInterval(run, 3e5), b = setInterval(() => ctx.flushOutbox().catch(e => console.error('outbox:', e.message)), 15e3);
    return () => { clearInterval(a); clearInterval(b); };
  }
  return { check, backup, mirror, start };
}
