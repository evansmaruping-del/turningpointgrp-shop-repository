import { can } from './auth.js';
import { fail, now, r3, rand, v } from './lib.js';

export function tradingModule(ctx) {
  const { db } = ctx;
  const counters = branch => db.prepare('SELECT c.*, m.name machine, m.type FROM counters c JOIN machines m ON m.id=c.machine_id WHERE m.branch_id=? AND m.active=1 AND c.active=1 ORDER BY m.id,c.id').all(branch);
  const live = (sid, phase) => db.prepare('SELECT r.*, f.token photo, u.name user_name FROM readings r LEFT JOIN files f ON f.id=r.photo_id JOIN users u ON u.id=r.user_id WHERE session_id=? AND phase=? AND superseded_by IS NULL').all(sid, phase);
  const prevClose = (cid, sid) => db.prepare("SELECT value, session_id FROM readings WHERE counter_id=? AND phase='close' AND superseded_by IS NULL AND session_id<? ORDER BY session_id DESC LIMIT 1").get(cid, sid);

  function photo(user, id, required, label, round) {
    if (!id) { if (required) fail(`Add a photo for ${label}`); return null; }
    const f = db.prepare('SELECT * FROM files WHERE id=?').get(v.id(id, 'Photo'));
    if (!f || f.purpose !== 'reading' || f.user_id !== user.id) fail(`Photo for ${label} was not found. Take it again.`);
    // One screen can show several counters, so a photo may be shared within one machine's own reading round.
    const used = db.prepare('SELECT r.session_id FROM readings r JOIN files f ON f.id=r.photo_id JOIN counters c ON c.id=r.counter_id WHERE f.sha256=? AND r.superseded_by IS NULL AND NOT (r.session_id=? AND r.phase=? AND c.machine_id=?) LIMIT 1').get(f.sha256, round.session, round.phase, round.machine);
    return { ...f, reused: used };
  }
  // A photo was uploaded without a number. Until a manager enters it, "value" only holds the last known reading and is never used in a sum.
  const NEEDED = 'number needed', waits = r => !!r?.ocr_status?.endsWith(NEEDED), isCarried = r => !!r?.ocr_status?.startsWith('carried over');
  // The last closing reading of a counter, when it is to be used as the next opening.
  const carried = (cid, sid) => ctx.set('carry_readings') ? db.prepare("SELECT r.*, s.biz_date FROM readings r JOIN trading_sessions s ON s.id=r.session_id WHERE counter_id=? AND phase='close' AND superseded_by IS NULL AND session_id<? ORDER BY session_id DESC LIMIT 1").get(cid, sid) : undefined;
  // What the opening report still needs: counters without an earlier closing, such as on the first day or for a new machine.
  function openingNeeds(branch) {
    const all = counters(branch), last = all.map(c => carried(c.id, Number.MAX_SAFE_INTEGER));
    return { counters: all.filter((c, i) => !last[i]), carried: { count: last.filter(Boolean).length, date: last.filter(Boolean).map(x => x.biz_date).sort().at(-1) ?? null } };
  }
  function takeReadings(user, session, list, phase) {
    const need = phase === 'open' ? counters(session.branch_id) : live(session.id, 'open').map(o => ({ ...db.prepare('SELECT c.*, m.name machine FROM counters c JOIN machines m ON m.id=c.machine_id WHERE c.id=?').get(o.counter_id), opened: o.value }));
    const given = new Map(v.arr(list ?? [], 'Readings').map(r => [r.counter_id, r]));
    for (const c of need) {
      const label = `${c.machine} – ${c.name}`, r = given.get(c.id), last = phase === 'open' && carried(c.id, session.id);
      if (last) {
        db.prepare("INSERT INTO readings(session_id,counter_id,phase,value,photo_id,note,user_id,created_at,prev_value,ocr_status) VALUES(?,?,'open',?,?,?,?,?,?,?)").run(session.id, c.id, last.value, last.photo_id, `From the closing report of ${last.biz_date}`, last.user_id, now(), last.value, waits(last) ? `carried over, ${NEEDED}` : 'carried over');
        continue;
      }
      const typed = r ? v.num(r.value, `Reading for ${label}`, { opt: true, max: 1e12 }) : null, must = phase === 'open' || ctx.set('require_photos');
      if (typed === null && (must || !r?.photo_id)) fail(must ? `Enter the reading for ${label}` : `Enter the reading for ${label}, or upload a photo of it`);
      const f = photo(user, r.photo_id, ctx.set('require_photos'), label, { session: session.id, phase, machine: c.machine_id }), note = v.str(r.note, 'Note', { opt: true });
      const prev = phase === 'open' ? prevClose(c.id, session.id)?.value ?? null : c.opened;
      const value = typed ?? prev;
      if (phase === 'close' && value < prev && !note) fail(`${label}: closing reading is lower than the opening reading. Check it, or add a note explaining why (for example, the counter was reset).`, 400, 'note');
      const id = db.prepare('INSERT INTO readings(session_id,counter_id,phase,value,photo_id,note,user_id,created_at,prev_value,ocr_status) VALUES(?,?,?,?,?,?,?,?,?,?)').run(session.id, c.id, phase, value, f?.id ?? null, note, user.id, now(), prev, typed === null ? NEEDED : f ? 'waiting' : 'no photo').lastInsertRowid;
      if (f?.reused) ctx.raise({ type: 'photo_reused', severity: 'high', branch_id: session.branch_id, title: `Counter photo used before: ${label}`, detail: `The same image was already submitted for another reading.`, ref_type: 'session', ref_id: session.id, user_id: user.id });
      if (phase === 'open' && prev !== null && value !== prev) ctx.raise({ type: 'afterhours_usage', severity: value < prev ? 'high' : 'warning', branch_id: session.branch_id, title: `${label}: counter moved between closing and opening`, detail: `Last closing ${prev}, opening ${value}: ${r3(value - prev)} ${c.unit}(s) with no trading session open.`, ref_type: 'session', ref_id: session.id, user_id: user.id });
      if (phase === 'close' && value < prev) ctx.raise({ type: 'counter_reversed', severity: 'high', branch_id: session.branch_id, title: `${label}: closing reading is below opening`, detail: `${prev} → ${value}. Note given: ${note}`, ref_type: 'session', ref_id: session.id, user_id: user.id });
      if (typed !== null) ctx.ocr?.(id);
    }
  }

  function open(user, b, ip) {
    return ctx.tx(() => {
      if (ctx.session(user.branch_id)) fail('The shop is already open');
      const float = v.cents(b.float_cents, 'Cash float');
      const last = db.prepare("SELECT * FROM trading_sessions WHERE branch_id=? ORDER BY id DESC LIMIT 1").get(user.branch_id);
      const id = db.prepare('INSERT INTO trading_sessions(branch_id,biz_date,opened_at,opened_by,float_cents) VALUES(?,?,?,?,?)').run(user.branch_id, ctx.today(), now(), user.id, float).lastInsertRowid;
      const s = db.prepare('SELECT * FROM trading_sessions WHERE id=?').get(id);
      takeReadings(user, s, b.readings, 'open');
      if (last) { const left = last.counted_cents - (last.banked_cents || 0); if (left !== float) ctx.raise({ type: 'float_mismatch', severity: 'warning', branch_id: user.branch_id, title: `Opening float differs from cash left at closing by ${rand(float - left)}`, detail: `Left in the till: ${rand(left)}. Opening float: ${rand(float)}.`, ref_type: 'session', ref_id: id, user_id: user.id }); }
      ctx.audit(user, 'session.open', 'session', id, { float, counters: b.readings?.length ?? 0, carried_over: db.prepare("SELECT COUNT(*) n FROM readings WHERE session_id=? AND ocr_status='carried over'").get(id).n }, ip);
      return { id };
    });
  }

  const variance = (s, m) => ctx.raise({ type: 'machine_variance', severity: 'high', branch_id: s.branch_id, title: `${m.machine} – ${m.counter}: ${Math.abs(m.unaccounted)} ${m.unit}(s) ${m.unaccounted > 0 ? 'unaccounted for' : 'more recorded than printed'}`, detail: `Used ${m.usage}${m.members.length > 1 ? ` (${m.members.map(x => `${x.machine}: ${x.usage}`).join(', ')})` : ''}, billable ${m.billable}, authorised non-billable ${m.nonbillable}. ${m.value_cents === null ? 'No selling price set.' : 'Estimated value ' + rand(m.value_cents) + '.'}`, ref_type: 'session', ref_id: s.id, dedupe: `mv:${s.id}:${m.counter_id}` });

  function close(user, b, ip) {
    return ctx.tx(() => {
      const s = ctx.needSession(user.branch_id);
      if (b.session_id !== s.id) fail('This closing form is out of date. Reload the page.');
      const counted = v.cents(b.counted_cents, 'Cash counted'), card = v.cents(b.card_batch_cents, 'Yoco batch total', { opt: true }), banked = v.cents(b.banked_cents ?? 0, 'Cash removed for banking');
      if (banked > counted) fail('Cash removed is more than the cash counted');
      if (b.declared !== true) fail('Tick the declaration to submit the closing report');
      const cardSales = db.prepare("SELECT 1 FROM payments WHERE session_id=? AND method='card'").get(s.id);
      if (cardSales && card === null) fail('Enter the Yoco batch total for today');
      takeReadings(user, s, b.readings, 'close');
      const declaration = `I, ${user.name}, declare that the cash count, card total and machine readings in this report are true and complete.`;
      db.prepare("UPDATE trading_sessions SET status='closed',closed_at=?,closed_by=?,counted_cents=?,count_detail=?,card_batch_cents=?,banked_cents=?,close_note=?,declaration=? WHERE id=?")
        .run(now(), user.id, counted, JSON.stringify(b.count_detail ?? {}).slice(0, 1000), card, banked, v.str(b.note, 'Note', { opt: true, max: 1000 }), declaration, s.id);
      const r = recon(s.id);
      ctx.audit(user, 'session.close', 'session', s.id, { counted, expected: r.cash.expected, variance: r.cash.variance }, ip);
      const tol = ctx.set('cash_tolerance_cents');
      if (Math.abs(r.cash.variance) > tol) ctx.raise({ type: 'cash_variance', severity: r.cash.variance < 0 ? 'high' : 'warning', branch_id: s.branch_id, title: `Cash ${r.cash.variance < 0 ? 'short' : 'over'} by ${rand(Math.abs(r.cash.variance))} on ${s.biz_date}`, detail: `Expected ${rand(r.cash.expected)}, counted ${rand(counted)}. Closed by ${user.name}.`, ref_type: 'session', ref_id: s.id, user_id: user.id });
      if (r.cash.card_variance !== null && Math.abs(r.cash.card_variance) > tol) ctx.raise({ type: 'card_variance', severity: 'high', branch_id: s.branch_id, title: `Card total differs from Yoco by ${rand(Math.abs(r.cash.card_variance))} on ${s.biz_date}`, detail: `Recorded ${rand(r.cash.methods.card)}, Yoco batch ${rand(card)}.`, ref_type: 'session', ref_id: s.id, user_id: user.id });
      for (const m of r.machines) if (m.flag) variance(s, m);
      const wait = r.machines.flatMap(m => m.members).filter(m => m.waiting);
      if (wait.length) ctx.raise({ type: 'reading_needed', severity: 'warning', branch_id: s.branch_id, title: `${wait.length} machine reading(s) of ${s.biz_date} still need a number`, detail: `Open the report and enter the numbers from the photos: ${wait.map(m => `${m.machine} – ${m.counter}`).join(', ')}.`, ref_type: 'session', ref_id: s.id, dedupe: `need:${s.id}` });
      const head = ctx.auditHead();
      ctx.notify(`Closing report ${s.biz_date}`, `Revenue: ${rand(r.revenue)}\nCash: ${rand(r.cash.methods.cash)}  Card: ${rand(r.cash.methods.card)}  EFT: ${rand(r.cash.methods.eft)}\nCash difference: ${rand(r.cash.variance)}\nMachine counters over tolerance: ${r.machines.filter(m => m.flag).length}\n${wait.length ? `Machine numbers still to enter from photos: ${wait.length}\n` : ''}Closed by: ${user.name}\nAudit seal: ${head.id}/${head.hash.slice(0, 16)}`);
      return { id: s.id };
    });
  }

  // Counters on different machines that print the same products are checked as one group: total used against total sold.
  function groups(cs) {
    const parent = new Map(cs.map(c => [c.id, c.id])), root = i => parent.get(i) === i ? i : root(parent.get(i));
    const byId = new Map(cs.map(c => [c.id, c]));
    for (const l of db.prepare('SELECT a.counter_id a, b.counter_id b FROM product_counters a JOIN product_counters b ON b.product_id=a.product_id AND b.counter_id>a.counter_id JOIN products p ON p.id=a.product_id WHERE p.active=1').all()) {
      const x = byId.get(l.a), y = byId.get(l.b);
      if (x && y && x.unit === y.unit && x.machine_id !== y.machine_id) parent.set(Math.max(root(x.id), root(y.id)), Math.min(root(x.id), root(y.id)));
    }
    return [...Map.groupBy(cs, c => root(c.id)).values()];
  }

  function recon(id) {
    const s = db.prepare('SELECT s.*, o.name opened_name, c.name closed_name, a.name approved_name FROM trading_sessions s JOIN users o ON o.id=s.opened_by LEFT JOIN users c ON c.id=s.closed_by LEFT JOIN users a ON a.id=s.approved_by WHERE s.id=?').get(id);
    if (!s) fail('Report not found', 404);
    if (s.snapshot) { const snap = JSON.parse(s.snapshot); delete s.snapshot; return { ...snap, session: s, readings: { open: live(id, 'open'), close: live(id, 'close') } }; }
    delete s.snapshot;
    const one = (q, ...a) => db.prepare(q).get(...a).n;
    const methods = { cash: 0, card: 0, eft: 0, online: 0 };
    for (const r of db.prepare('SELECT method,SUM(amount_cents) n FROM payments WHERE session_id=? GROUP BY method').all(id)) methods[r.method] = r.n;
    const mv = k => one('SELECT COALESCE(SUM(amount_cents),0) n FROM cash_movements WHERE session_id=? AND kind=?', id, k);
    const expenses = mv('expense'), drops = mv('drop'), adds = mv('add'), expected = s.float_cents + methods.cash + adds - expenses - drops;
    const gross = one("SELECT COALESCE(SUM(total_cents),0) n FROM sales WHERE session_id=? AND status='completed'", id), refunds = one('SELECT COALESCE(SUM(amount_cents),0) n FROM refunds WHERE session_id=?', id);
    const deposits = one("SELECT COALESCE(SUM(amount_cents),0) n FROM payments WHERE session_id=? AND kind='deposit'", id);
    const outstanding = one('SELECT COALESCE(SUM(b.balance_cents),0) n FROM sales s JOIN sale_balance b ON b.sale_id=s.id WHERE s.session_id=?', id);
    const cash = { float: s.float_cents, methods, adds, expenses, drops, expected, counted: s.counted_cents, variance: s.counted_cents === null ? null : s.counted_cents - expected, card_batch: s.card_batch_cents, card_variance: s.card_batch_cents === null ? null : s.card_batch_cents - methods.card, banked: s.banked_cents };
    const closes = new Map(live(id, 'close').map(r => [r.counter_id, r])), opens = live(id, 'open');
    const machines = groups(opens.map(o => db.prepare('SELECT c.*, m.name machine FROM counters c JOIN machines m ON m.id=c.machine_id WHERE c.id=?').get(o.counter_id))).map(cs => {
      const ids = JSON.stringify(cs.map(c => c.id)), IN = 'IN (SELECT value FROM json_each(?))', add = f => r3(cs.reduce((t, c) => t + f(c), 0));
      const members = cs.map(c => { const o = opens.find(x => x.counter_id === c.id), e = closes.get(c.id), no = [waits(o), waits(e)]; return { counter_id: c.id, machine_id: c.machine_id, machine: c.machine, counter: c.name, waiting: no[0] || no[1], open: no[0] ? null : o.value, close: no[1] ? null : e?.value ?? null, prev_close: o.prev_value, between: no[0] || o.prev_value === null ? null : r3(o.value - o.prev_value), usage: e && !no[0] && !no[1] ? r3(e.value - o.value) : null }; });
      const sold = st => r3(one(`SELECT COALESCE(SUM(i.counter_units),0) n FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE s.session_id=? AND s.status=? AND i.counter_id ${IN}`, id, st, ids));
      const billableSales = sold('completed'), cancelled = sold('cancelled');
      const prod = (st, jobs) => r3(one(`SELECT COALESCE(SUM(units),0) n FROM production_logs WHERE session_id=? AND counter_id ${IN} AND status=? AND kind${jobs ? '=' : '<>'}'job'`, id, ids, st));
      const jobUnits = prod('recorded', true), nonbillable = prod('approved', false), pending = prod('pending', false), billable = r3(billableSales + jobUnits);
      const usage = members.some(m => m.usage === null) ? null : r3(members.reduce((t, m) => t + m.usage, 0)), unaccounted = usage === null ? null : r3(usage - billable - nonbillable);
      const pct = usage ? r3(unaccounted / usage * 100) : unaccounted ? 100 : 0;
      const avg = one(`SELECT SUM(i.line_cents)*1.0/SUM(i.counter_units) n FROM sale_items i JOIN sales s ON s.id=i.sale_id WHERE s.session_id=? AND i.counter_id ${IN} AND i.counter_units>0 AND s.status='completed'`, id, ids);
      const listAvg = one(`SELECT AVG(p.price_cents/pc.units_per_qty) n FROM product_counters pc JOIN products p ON p.id=pc.product_id WHERE pc.counter_id ${IN} AND p.price_cents IS NOT NULL AND pc.units_per_qty>0`, ids);
      const price = cs.find(c => c.value_cents !== null)?.value_cents ?? avg ?? listAvg;
      const allowed = Math.max(add(c => c.tolerance_units ?? ctx.set('tolerance_units')), add(c => Math.abs(members.find(m => m.counter_id === c.id).usage || 0) * (c.tolerance_pct ?? ctx.set('tolerance_pct')) / 100));
      const solo = members.length === 1, names = k => [...new Set(members.map(m => m[k]))].join(' + ');
      return { counter_id: cs[0].id, machine_id: solo ? cs[0].machine_id : null, machine: names('machine'), counter: names('counter'), unit: cs[0].unit, open: solo ? members[0].open : null, close: solo ? members[0].close : null, prev_close: solo ? members[0].prev_close : null, between: solo ? members[0].between : null, members, waiting: members.some(m => m.waiting), usage, billable, billable_sales: billableSales, billable_jobs: jobUnits, nonbillable, pending, cancelled, unaccounted, pct: usage === null ? null : pct, price_cents: price ?? null, value_cents: unaccounted === null || price == null ? null : Math.round(unaccounted * price), allowed: r3(allowed), flag: unaccounted !== null && Math.abs(unaccounted) > allowed };
    });
    return { session: s, cash, revenue: gross - refunds, gross, refunds, deposits, outstanding, sales_count: one("SELECT COUNT(*) n FROM sales WHERE session_id=? AND status='completed'", id), cancelled_count: one("SELECT COUNT(*) n FROM sales WHERE session_id=? AND status='cancelled'", id), machines, readings: { open: opens, close: [...closes.values()] } };
  }

  function view(user, id) {
    const r = recon(id), s = r.session;
    if (s.branch_id !== user.branch_id && user.role !== 'owner') fail('Report not found', 404);
    if (!can(user, 'report') && s.closed_by !== user.id && s.opened_by !== user.id) fail('You do not have access to this report', 403);
    // Blind count: till staff never see the expected figures while the session is still open.
    if (!can(user, 'report') && s.status === 'open') fail('Totals are available once the closing report is submitted', 403);
    r.movements = db.prepare('SELECT m.*,u.name user_name,a.name approved_name FROM cash_movements m JOIN users u ON u.id=m.user_id JOIN users a ON a.id=m.approved_by WHERE session_id=?').all(id);
    r.production = db.prepare('SELECT p.*,u.name user_name,c.name counter,m.name machine,j.job_no FROM production_logs p JOIN users u ON u.id=p.user_id JOIN counters c ON c.id=p.counter_id JOIN machines m ON m.id=c.machine_id LEFT JOIN jobs j ON j.id=p.job_id WHERE session_id=? ORDER BY p.id').all(id);
    r.drawer = db.prepare('SELECT d.*,u.name user_name FROM drawer_events d JOIN users u ON u.id=d.user_id WHERE session_id=?').all(id);
    return r;
  }

  function approve(user, id, b, ip) {
    return ctx.tx(() => {
      const r = recon(id), s = r.session;
      if (s.branch_id !== user.branch_id && user.role !== 'owner') fail('Report not found', 404);
      if (s.status !== 'closed') fail(s.status === 'open' ? 'This session has not been closed yet' : 'Already approved');
      if (user.role !== 'owner' && [s.closed_by, s.opened_by].includes(user.id)) fail('Someone who opened or closed this session cannot also approve it', 403);
      if (db.prepare("SELECT 1 FROM production_logs WHERE session_id=? AND status='pending'").get(id)) fail('Decide the waiting test/damaged print entries first');
      if (r.machines.some(m => m.waiting)) fail('Enter the missing machine numbers from the photos first');
      const flagged = r.machines.some(m => m.flag) || Math.abs(r.cash.variance) > ctx.set('cash_tolerance_cents');
      const note = v.str(b.note, 'A note explaining the differences', { opt: !flagged, max: 1000 });
      const { session, readings, ...snap } = r;
      db.prepare("UPDATE trading_sessions SET status='approved',approved_at=?,approved_by=?,approve_note=?,snapshot=? WHERE id=?").run(now(), user.id, note, JSON.stringify(snap), id);
      ctx.audit(user, 'session.approve', 'session', id, { note, cash_variance: r.cash.variance, machine_flags: r.machines.filter(m => m.flag).length }, ip);
    });
  }

  // Corrections never overwrite: the wrong reading stays on record and points to its replacement.
  function correct(user, readingId, b, ip) {
    return ctx.tx(() => {
      const r = db.prepare('SELECT r.*, s.status sstatus, s.branch_id FROM readings r JOIN trading_sessions s ON s.id=r.session_id WHERE r.id=?').get(readingId);
      if (!r || (r.branch_id !== user.branch_id && user.role !== 'owner')) fail('Reading not found', 404);
      if (r.superseded_by) fail('This reading was already corrected');
      if (r.sstatus === 'approved') fail('This report is approved and locked');
      const value = v.num(b.value, 'Reading', { max: 1e12 }), note = v.str(b.note, 'Reason for the correction', { min: 5 });
      const replace = (r, prev, status, note) => {
        db.prepare('UPDATE readings SET superseded_by=? WHERE id=?').run(r.id, r.id);
        const id = db.prepare('INSERT INTO readings(session_id,counter_id,phase,value,photo_id,note,user_id,created_at,prev_value,ocr_status,ocr_text,verified_by,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(r.session_id, r.counter_id, r.phase, value, r.photo_id, waits(r) ? `Entered from the photo: ${note}` : `Corrected from ${r.value}: ${note}`, user.id, now(), prev, status, r.ocr_text, user.id, now()).lastInsertRowid;
        db.prepare('UPDATE readings SET superseded_by=? WHERE id=?').run(id, r.id); return id;
      };
      const label = () => { const c = db.prepare('SELECT c.name, m.name machine FROM counters c JOIN machines m ON m.id=c.machine_id WHERE c.id=?').get(r.counter_id); return `${c.machine} – ${c.name}`; };
      if (r.phase === 'open' && isCarried(r)) {
        // Changing only the opening would hide the difference between the two days.
        const from = db.prepare("SELECT s.biz_date, s.status FROM readings x JOIN trading_sessions s ON s.id=x.session_id WHERE x.counter_id=? AND x.phase='close' AND x.superseded_by IS NULL AND x.session_id<? ORDER BY x.session_id DESC LIMIT 1").get(r.counter_id, r.session_id);
        if (from.status !== 'approved') fail(`This reading comes from the closing report of ${from.biz_date}. Correct it there and this one follows.`);
        ctx.raise({ type: 'afterhours_usage', severity: 'high', branch_id: r.branch_id, title: `${label()}: opening no longer matches the last closing`, detail: `Closing of ${from.biz_date} (locked): ${r.value}. Opening corrected to ${value} by ${user.name}: ${note}`, ref_type: 'session', ref_id: r.session_id, user_id: user.id });
      }
      if (r.phase === 'close') {
        const next = db.prepare("SELECT r.*, s.status sstatus, s.biz_date FROM readings r JOIN trading_sessions s ON s.id=r.session_id WHERE r.counter_id=? AND r.phase='open' AND r.superseded_by IS NULL AND r.session_id>? ORDER BY r.session_id LIMIT 1").get(r.counter_id, r.session_id);
        if (isCarried(next)) {
          if (next.sstatus === 'approved') fail(`The report of ${next.biz_date} started from this reading and is already locked.`);
          const nid = replace(next, value, 'carried over', note); ctx.audit(user, 'reading.correct', 'reading', nid, { from: next.value, to: value, phase: 'open', session: next.session_id, note, follows: r.id }, ip);
        }
      }
      const id = replace(r, r.prev_value, 'corrected', note);
      if (waits(r)) {
        // The comparison could not be made at closing, so it is made now, also for a next day that was already closed.
        if (value < r.prev_value) ctx.raise({ type: 'counter_reversed', severity: 'high', branch_id: r.branch_id, title: `${label()}: closing reading is below opening`, detail: `${r.prev_value} → ${value}. Entered from the photo by ${user.name}.`, ref_type: 'session', ref_id: r.session_id, user_id: user.id });
        for (const sid of new Set([r.session_id, db.prepare("SELECT session_id s FROM readings WHERE counter_id=? AND phase='open' AND superseded_by IS NULL AND session_id>? ORDER BY session_id LIMIT 1").get(r.counter_id, r.session_id)?.s].filter(Boolean))) {
          const x = recon(sid); for (const m of x.machines) if (m.flag && m.members.some(k => k.counter_id === r.counter_id)) variance(x.session, m);
          if (!x.machines.some(m => m.waiting)) db.prepare("UPDATE exceptions SET status='resolved',resolution='All numbers entered',resolved_by=?,resolved_at=? WHERE dedupe=? AND status<>'resolved'").run(user.id, now(), `need:${sid}`);
        }
      }
      ctx.audit(user, 'reading.correct', 'reading', id, { from: waits(r) ? null : r.value, to: value, phase: r.phase, session: r.session_id, note }, ip);
    });
  }
  function verifyReading(user, id, ip) {
    const r = db.prepare('SELECT r.*, s.branch_id FROM readings r JOIN trading_sessions s ON s.id=r.session_id WHERE r.id=?').get(id);
    if (!r || (r.branch_id !== user.branch_id && user.role !== 'owner')) fail('Reading not found', 404);
    if (r.user_id === user.id && user.role !== 'owner') fail('Someone else must verify your reading', 403);
    db.prepare('UPDATE readings SET verified_by=?, verified_at=? WHERE id=?').run(user.id, now(), id);
    ctx.audit(user, 'reading.verify', 'reading', id, {}, ip);
  }

  function logProduction(user, b, ip) {
    return ctx.tx(() => {
      const s = ctx.needSession(user.branch_id), kind = v.one(b.kind, ['job', 'test', 'damaged', 'reprint', 'maintenance', 'internal'], 'Type');
      const c = db.prepare('SELECT c.*,m.name machine FROM counters c JOIN machines m ON m.id=c.machine_id WHERE c.id=? AND m.branch_id=? AND m.active=1').get(v.id(b.counter_id, 'Machine'), user.branch_id); if (!c) fail('Machine not found');
      const units = v.num(b.units, 'Units', { min: 0.001, max: 1e6 });
      let job = null;
      if (b.job_id) { job = db.prepare('SELECT * FROM jobs WHERE id=? AND branch_id=?').get(v.id(b.job_id, 'Job'), user.branch_id); if (!job) fail('Job not found'); }
      if (kind === 'job') { if (!job) fail('Choose the job card'); if (!['in_production', 'quality_control'].includes(job.status)) fail('Scan the job card and start production first'); if (!can(user, 'job.produce')) fail('Not allowed', 403); }
      const reason = v.str(b.reason, 'Reason', { opt: kind === 'job', min: 3 });
      const auto = user.role === 'owner' || units <= ctx.set('nonbillable_auto_units'), status = kind === 'job' ? 'recorded' : auto ? 'approved' : 'pending';
      const id = db.prepare('INSERT INTO production_logs(session_id,counter_id,kind,units,job_id,reason,user_id,status,approved_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(s.id, c.id, kind, units, job?.id ?? null, reason, user.id, status, user.role === 'owner' && kind !== 'job' ? user.id : null, now()).lastInsertRowid;
      if (status === 'pending') ctx.approvals.request(user, { type: 'production', payload: { log_id: id }, reason, summary: `${kind} prints: ${units} ${c.unit}(s) on ${c.machine} – ${c.name}` }, ip);
      if (kind === 'job') {
        const exp = ctx.jobs.expectedUnits(job.id, c.id), done = db.prepare("SELECT SUM(units) n FROM production_logs WHERE job_id=? AND counter_id=? AND kind='job'").get(job.id, c.id).n;
        if (exp > 0 && done > exp * (1 + (c.tolerance_pct ?? ctx.set('tolerance_pct')) / 100) + (c.tolerance_units ?? ctx.set('tolerance_units'))) ctx.raise({ type: 'job_overrun', severity: 'warning', branch_id: user.branch_id, title: `${job.job_no}: more produced than ordered`, detail: `${r3(done)} ${c.unit}(s) logged against ${r3(exp)} expected on ${c.machine}.`, ref_type: 'job', ref_id: job.id, user_id: user.id, dedupe: `over:${job.id}:${c.id}` });
      }
      ctx.audit(user, 'production.log', 'production', id, { kind, units, counter: c.id, job: job?.job_no, reason }, ip);
      return { id, status };
    });
  }
  function drawer(user, b, ip) {
    return ctx.tx(() => {
      const s = ctx.needSession(user.branch_id), reason = v.str(b.reason, 'Reason', { min: 3 });
      const id = db.prepare('INSERT INTO drawer_events(session_id,user_id,reason,created_at) VALUES(?,?,?,?)').run(s.id, user.id, reason, now()).lastInsertRowid;
      ctx.audit(user, 'drawer.open', 'drawer', id, { reason }, ip);
      ctx.sales.pattern(user, 'drawer', "SELECT COUNT(*) n FROM drawer_events WHERE user_id=? AND substr(datetime(created_at,'+2 hours'),1,10)=?", 'flag_drawer', 'no-sale drawer openings');
    });
  }
  return { openingNeeds, counters, open, close, recon, view, approve, correct, verifyReading, logProduction, drawer };
}
