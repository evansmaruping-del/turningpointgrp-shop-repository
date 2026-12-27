import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { openDb } from './db.js';
import { makeAuth } from './auth.js';
import { AppError, bizDate, fail, now, v } from './lib.js';

// key: [default, type, group, label, help]
export const SETTINGS = {
  business_name: ['Tippy Print', 'text', 'Business', 'Business name'],
  parent_name: ['Turning Point Group', 'text', 'Business', 'Parent company'],
  address: ['10 Goldman Street, Florida, Johannesburg', 'text', 'Business', 'Address'],
  phone: ['+27 81 329 9808', 'text', 'Business', 'Phone number on receipts'],
  email: ['shop@turningpointgrp.co.za', 'text', 'Business', 'Email address on receipts'],
  reg_no: ['TP Trading & Consulting (Pty) Ltd 2012/208420/07', 'text', 'Business', 'Registered company and number'],
  bank_details: ['', 'long', 'Business', 'EFT bank details shown to customers'],
  receipt_footer: ['Thank you for supporting Tippy Print.', 'long', 'Business', 'Receipt footer'],
  vat_registered: [false, 'yesno', 'VAT', 'Registered for VAT?', 'Receipts show no VAT until this is set to Yes.'],
  vat_no: ['', 'text', 'VAT', 'VAT number'],
  vat_rate: [15, 'num', 'VAT', 'VAT rate (%)', 'Selling prices are treated as VAT-inclusive.'],
  open_time: ['', 'time', 'Trading hours', 'Opening time', 'Late-opening alerts start once this is set.'],
  close_time: ['', 'time', 'Trading hours', 'Closing time'],
  trading_days: ['1,2,3,4,5,6', 'text', 'Trading hours', 'Trading days', '1 = Monday to 7 = Sunday, separated by commas.'],
  grace_minutes: [30, 'num', 'Trading hours', 'Grace period before late alerts (minutes)'],
  discount_max_cashier: [0, 'num', 'Limits', 'Cashier discount limit without approval (%)'],
  discount_max_manager: [0, 'num', 'Limits', 'Manager discount limit without approval (%)'],
  deposit_min_pct: [0, 'num', 'Limits', 'Minimum job deposit (%)', 'At 0, any deposit amount releases the job.'],
  history_days_cashier: [1, 'num', 'Limits', 'Days of own transactions a cashier may view'],
  tolerance_pct: [0, 'num', 'Variance tolerances', 'Machine variance tolerance (%)', 'Used unless a machine counter has its own.'],
  tolerance_units: [0, 'num', 'Variance tolerances', 'Machine variance tolerance (units)', 'The larger of the two tolerances applies.'],
  cash_tolerance_cents: [0, 'money', 'Variance tolerances', 'Cash and card difference tolerance'],
  nonbillable_auto_units: [0, 'num', 'Variance tolerances', 'Test/damaged prints allowed per entry without approval'],
  require_photos: [false, 'bool', 'Controls', 'Require a photo and a typed number for every machine reading', 'When off, staff do either one: type the number, or upload a photo and a manager enters the number later.'],
  carry_readings: [true, 'bool', 'Controls', 'Use the closing readings as the next opening', 'Staff photograph and read the machines once a day, at closing. Prints made overnight then count in the next day. Turn off to read the machines at opening too and get a separate after-hours alert.'],
  card_ref_required: [false, 'bool', 'Controls', 'Require a Yoco reference on card payments'],
  flag_cancellations: [3, 'num', 'Alert thresholds', 'Cancellations per employee per day'],
  flag_refunds: [3, 'num', 'Alert thresholds', 'Refunds per employee per day'],
  flag_discounts: [5, 'num', 'Alert thresholds', 'Discounted sales per employee per day'],
  flag_drawer: [5, 'num', 'Alert thresholds', 'No-sale drawer openings per employee per day'],
  unpaid_days: [1, 'num', 'Alert thresholds', 'Days before a finished, unpaid job is flagged'],
  notify_email: ['', 'text', 'Notifications', 'Send alerts to email', 'Needs SMTP settings on the server. Separate addresses with commas.'],
  notify_whatsapp: ['', 'text', 'Notifications', 'Send alerts to WhatsApp number', 'International format, e.g. 27821234567. Needs WhatsApp Cloud API settings on the server.'],
  notify_min_severity: ['warning', 'severity', 'Notifications', 'Send when severity is at least'],
  notify_muted: ['', 'text', 'Notifications', 'Alert types not sent by email/WhatsApp', 'Comma-separated type names, as shown on the alerts page. They still appear in the app.'],
  login_max_attempts: [5, 'num', 'Security', 'Failed sign-ins before an account locks'],
  login_lock_minutes: [15, 'num', 'Security', 'Lock duration (minutes)'],
  idle_minutes: [30, 'num', 'Security', 'Sign out after inactivity (minutes)'],
  backup_keep: [30, 'num', 'Security', 'Daily backups to keep'],
};
const SEV = { info: 0, warning: 1, high: 2 };

export function createContext(cfg) {
  const db = openDb(cfg.dbFile, cfg.shopMachines);
  const ctx = { db, cfg };
  let auditKey = cfg.auditKey;
  if (!auditKey) {
    const f = path.join(cfg.dataDir, 'audit.key');
    if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    auditKey = fs.readFileSync(f, 'utf8').trim();
  }
  const cache = new Map();
  ctx.set = k => { if (!cache.has(k)) { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); cache.set(k, r ? JSON.parse(r.value) : SETTINGS[k][0]); } return cache.get(k); };
  ctx.allSettings = () => Object.entries(SETTINGS).map(([key, [def, type, group, label, help]]) => ({ key, type, group, label, help, value: ctx.set(key), configured: !!db.prepare('SELECT 1 FROM settings WHERE key=?').get(key) }));
  ctx.saveSettings = (vals, user, ip) => {
    for (const [k, x] of Object.entries(vals)) {
      const d = SETTINGS[k]; if (!d) fail('Unknown setting ' + k);
      const [, t, , label] = d;
      if (t === 'num') { v.num(x, label, { max: 100000 }); if (k === 'idle_minutes' && x < 2) fail('Inactivity sign-out must be at least 2 minutes'); if (k === 'login_max_attempts' && x < 3) fail('Allow at least 3 sign-in attempts'); }
      else if (t === 'money') v.cents(x, label);
      else if (t === 'bool') { if (typeof x !== 'boolean') fail(label + ' is not valid'); }
      else if (t === 'yesno') { if (![true, false, null].includes(x)) fail(label + ' is not valid'); }
      else if (t === 'severity') v.one(x, Object.keys(SEV), label);
      else if (t === 'time') { if (x && !/^([01]\d|2[0-3]):[0-5]\d$/.test(x)) fail(label + ' must be a time such as 08:00'); }
      else if (typeof x !== 'string' || x.length > 1000) fail(label + ' is not valid');
      const before = ctx.set(k);
      if (before === x && db.prepare('SELECT 1 FROM settings WHERE key=?').get(k)) continue;
      db.prepare('INSERT INTO settings VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by').run(k, JSON.stringify(x), now(), user.id);
      cache.delete(k);
      if (before !== x) ctx.audit(user, 'setting.change', 'setting', null, { key: k, before, after: x }, ip);
    }
  };

  // ---- Audit trail: each entry is signed over the previous one, so an edited or removed entry breaks the chain.
  const sign = (prev, r) => crypto.createHmac('sha256', auditKey).update(JSON.stringify([prev, r.at, r.user_id, r.username, r.action, r.entity, r.entity_id, r.data, r.ip])).digest('hex');
  ctx.audit = (user, action, entity, entity_id, data, ip) => {
    const prev = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get()?.hash || 'start';
    const r = { at: now(), user_id: user?.id ?? null, username: user?.username ?? null, action, entity: entity ?? null, entity_id: entity_id == null ? null : Number(entity_id), data: data ? JSON.stringify(data) : null, ip: ip ?? null };
    db.prepare('INSERT INTO audit_log(at,user_id,username,action,entity,entity_id,data,ip,prev_hash,hash) VALUES(@at,@user_id,@username,@action,@entity,@entity_id,@data,@ip,@prev,@hash)').run({ ...r, prev, hash: sign(prev, r) });
  };
  ctx.verifyAudit = () => {
    let prev = 'start', n = 0, lastId = 0;
    for (const r of db.prepare('SELECT * FROM audit_log ORDER BY id').iterate()) {
      if (r.id !== lastId + 1 || r.prev_hash !== prev || r.hash !== sign(prev, r)) return { ok: false, checked: n, broken_at: r.id };
      prev = r.hash; lastId = r.id; n++;
    }
    // A chain cut off at the end still verifies, so also compare with the head recorded in the sequence of closing reports.
    const anchor = db.prepare("SELECT value FROM settings WHERE key='_audit_anchor'").get();
    if (anchor) { const a = JSON.parse(anchor.value); const r = db.prepare('SELECT hash FROM audit_log WHERE id=?').get(a.id); if (r?.hash !== a.hash) return { ok: false, checked: n, broken_at: a.id }; }
    return { ok: true, checked: n, head: prev };
  };
  ctx.auditHead = () => {
    const h = db.prepare('SELECT id,hash FROM audit_log ORDER BY id DESC LIMIT 1').get() || { id: 0, hash: 'start' };
    db.prepare("INSERT INTO settings VALUES('_audit_anchor',?,?,NULL) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(JSON.stringify(h), now());
    return h;
  };

  // ---- Alerts: always an in-app exception for investigation, plus email/WhatsApp when configured.
  ctx.raise = x => {
    const r = db.prepare('INSERT OR IGNORE INTO exceptions(branch_id,type,severity,title,detail,ref_type,ref_id,user_id,dedupe,created_at) VALUES(@branch_id,@type,@severity,@title,@detail,@ref_type,@ref_id,@user_id,@dedupe,@at)')
      .run({ branch_id: 1, detail: null, ref_type: null, ref_id: null, user_id: null, dedupe: null, ...x, at: now() });
    if (!r.changes) return null;
    const muted = String(ctx.set('notify_muted')).split(',').map(s => s.trim());
    if (SEV[x.severity] >= SEV[ctx.set('notify_min_severity')] && !muted.includes(x.type)) ctx.notify(x.title, [x.detail, 'This is an exception to investigate, not proof of wrongdoing.', cfg.publicUrl].filter(Boolean).join('\n\n'));
    return r.lastInsertRowid;
  };
  ctx.notify = (subject, body) => {
    if (cfg.smtp) for (const to of String(ctx.set('notify_email')).split(',').map(s => s.trim()).filter(Boolean)) ctx.queue('email', to, `[Tippy Print] ${subject}`, body);
    if (cfg.whatsapp && ctx.set('notify_whatsapp')) ctx.queue('whatsapp', String(ctx.set('notify_whatsapp')).replace(/\D/g, ''), subject, `${subject}. ${body}`.replace(/\s+/g, ' ').slice(0, 900));
  };
  ctx.queue = (channel, to, subject, body) => db.prepare('INSERT INTO outbox(channel,recipient,subject,body,created_at) VALUES(?,?,?,?,?)').run(channel, to, subject, body, now());
  const mailer = cfg.smtp ? nodemailer.createTransport(cfg.smtp) : null;
  let sending = false;
  ctx.flushOutbox = async () => {
    if (sending) return; sending = true;
    try {
      for (const m of db.prepare("SELECT * FROM outbox WHERE status='queued' AND tries<5 ORDER BY id LIMIT 20").all()) {
        try {
          if (m.channel === 'email') { if (!mailer) continue; await mailer.sendMail({ from: cfg.mailFrom, to: m.recipient, subject: m.subject, text: m.body }); }
          else {
            if (!cfg.whatsapp) continue;
            const w = cfg.whatsapp, r = await fetch(`https://graph.facebook.com/${w.version}/${w.phoneId}/messages`, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to: m.recipient, type: 'template', template: { name: w.template, language: { code: w.lang }, components: [{ type: 'body', parameters: [{ type: 'text', text: m.body }] }] } }) });
            if (!r.ok) throw new Error(`WhatsApp ${r.status}: ${(await r.text()).slice(0, 200)}`);
          }
          db.prepare("UPDATE outbox SET status='sent', sent_at=?, body='' WHERE id=?").run(now(), m.id);
        } catch (e) { db.prepare("UPDATE outbox SET tries=tries+1, error=?, status=CASE WHEN tries>=4 THEN 'failed' ELSE 'queued' END WHERE id=?").run(String(e.message).slice(0, 300), m.id); }
      }
    } finally { sending = false; }
  };

  // Transaction wrapper. Work attached to an error with onFail still happens after the rollback (e.g. logging a blocked attempt).
  ctx.tx = fn => { try { return db.transaction(fn).immediate(); } catch (e) { if (e.onFail) e.onFail(); throw e; } };
  ctx.block = (msg, onFail, status = 403, code) => { const e = new AppError(msg, status, code); e.onFail = onFail; throw e; };

  ctx.session = branch => db.prepare("SELECT * FROM trading_sessions WHERE branch_id=? AND status='open'").get(branch);
  ctx.needSession = branch => ctx.session(branch) || fail('The shop has not been opened yet. Complete the opening report first.', 409, 'closed');
  ctx.today = d => bizDate(d);
  ctx.auth = makeAuth(ctx);
  return ctx;
}
