import { $, METHOD, UNIT, api, approval, ask, badge, btn, busy, can, dialog, fields, fill, form, h, link, num, page, parseMoney, parseNum, payBadge, post, printNode, rand, state, table, toast, uuid, when, whenFull, words } from './core.js';

// ---- Offline queue. Each sale carries a unique reference, so sending it twice can never record it twice.
const QK = 'tp-queue';
export const queue = () => { try { return JSON.parse(localStorage.getItem(QK)) || []; } catch { return []; } };
const saveQueue = q => { localStorage.setItem(QK, JSON.stringify(q)); window.dispatchEvent(new Event('tp-net')); };
let syncing = false;
export async function sync(show) {
  if (syncing || !state.me || !can('sale') || !queue().length) return; syncing = true; let sent = 0;
  try {
    for (const s of queue()) {
      try { await post('/sales', s.body); saveQueue(queue().filter(x => x.body.client_ref !== s.body.client_ref)); sent++; }
      catch (e) { if (e.code === 'offline' || e.status === 401) break; saveQueue(queue().map(x => x.body.client_ref === s.body.client_ref ? { ...x, error: e.message } : x)); if (show) toast(`${s.body.offline_no}: ${e.message}`, true); }
    }
    if (sent) toast(`${sent} offline sale${sent > 1 ? 's' : ''} sent to the server`);
  } finally { syncing = false; }
}

let cart = [], discount = 0, customer = null, ref = uuid(), tab = 'quick', approvalId = null;
let act = null, fresh = true, last = null; // the line the number pad changes, and the sale just made
const reset = () => { cart = []; discount = 0; customer = null; ref = uuid(); approvalId = null; act = null; };
const listPrice = l => { if (l.p.open_price) return null; const t = [...l.p.tiers].reverse().find(t => l.qty >= t.min_qty); return t ? t.price_cents : l.p.price_cents; };
const unit = l => l.unit ?? listPrice(l);
const lineTotal = l => Math.round(l.qty * unit(l));
const sub = () => cart.reduce((a, l) => a + lineTotal(l), 0);
const total = () => sub() - discount;

export function posView() {
  if (!state.me.session) return page('Sell', h('div.panel.callout', h('h2', 'The shop has not been opened yet'), h('p', 'Record the cash float and machine counters first. Sales open as soon as that is done.'), state.offline ? h('p', 'You are offline, so the opening report cannot be submitted right now.') : can('session') && link('Start opening report', '#/till', 'button')));
  const cats = state.cat.categories, tiles = h('div.tiles'), tabs = h('div.tabs', { role: 'tablist' }), search = h('input', { type: 'search', placeholder: 'Search or scan a barcode', 'aria-label': 'Search products or scan barcode' });
  const cartEl = h('aside.cart'), bar = h('button.cartbar', { type: 'button', onclick: () => cartEl.classList.toggle('open') });
  const more = cats.slice(8), pickCat = k => { tab = k; search.value = ''; draw(); };
  const drawTabs = () => tabs.replaceChildren(...[['quick', 'Quick sale'], ...cats.slice(0, 8).map(c => [c.id, c.name])].map(([k, n]) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(tab === k), onclick: () => { tab = k; search.value = ''; draw(); } }, n)), ...(more.length ? [h('select', { 'aria-label': 'More categories', class: more.some(c => c.id === tab) ? 'on' : '', onchange: e => e.target.value && pickCat(Number(e.target.value)) }, h('option', { value: '' }, 'More categories'), more.map(c => h('option', { value: c.id, selected: c.id === tab }, c.name)))] : []));
  const draw = () => {
    drawTabs(); const q = search.value.trim().toLowerCase();
    const list = state.cat.products.filter(p => q ? p.name.toLowerCase().includes(q) || p.barcode === search.value.trim() : tab === 'quick' ? p.quick : p.category_id === tab);
    tiles.replaceChildren(...list.map(p => h('button.tile', { type: 'button', class: p.price_cents === null && !p.open_price ? 'off' : '', onclick: () => add(p) }, h('strong', p.name), h('span', p.open_price ? (p.price_cents === null ? 'Quoted price' : `From ${rand(p.price_cents)}`) : p.price_cents === null ? 'No price set' : `${rand(p.price_cents)} / ${UNIT[p.unit]}`))), ...(list.length ? [] : [h('p.empty', 'No products match.')]));
  };
  search.oninput = draw;
  search.onkeydown = e => { if (e.key !== 'Enter') return; const c = search.value.trim(), p = state.cat.products.find(p => p.barcode && p.barcode === c); if (p) { add(p); search.value = ''; draw(); } };

  async function add(p) {
    if (p.price_cents === null && !p.open_price) return toast(`${p.name} has no price yet. Ask a manager to set one.`, true);
    const same = cart.find(l => l.p.id === p.id && l.unit === null);
    if (same && !p.open_price && !['metre', 'sqm'].includes(p.unit)) { same.qty++; act = same; fresh = true; approvalId = null; return drawCart(); }
    const l = { p, qty: 1, unit: null, description: null };
    if (p.open_price || ['metre', 'sqm'].includes(p.unit)) { const v = await measure(l); if (!v) return; Object.assign(l, v); }
    cart.push(l); act = l; fresh = true; last = null; approvalId = null; drawCart();
  }
  const measure = l => form(l.p.name, [
    l.p.open_price && { k: 'description', label: 'What is it for?', req: false, value: l.description }, l.p.open_price && { k: 'unit', label: `Price per ${UNIT[l.p.unit]}`, type: 'money', value: l.unit ?? l.p.price_cents ?? undefined, help: l.p.price_cents === null ? 'A manager approves quoted prices.' : `At least ${rand(l.p.price_cents)}, unless a manager approves less.` },
    ...(l.p.unit === 'sqm' ? [{ k: 'w', label: 'Width (m)', type: 'num', half: true }, { k: 'ht', label: 'Height (m)', type: 'num', half: true }, { k: 'n', label: 'Copies', type: 'num', value: 1 }] : [{ k: 'qty', label: `Quantity (${UNIT[l.p.unit]})`, type: 'num', value: l.qty }])], async v => { const qty = l.p.unit === 'sqm' ? Math.round(v.w * v.ht * v.n * 1000) / 1000 : v.qty; if (!(qty > 0)) throw new Error('Enter a quantity above zero'); return { qty, ...(l.p.open_price ? { unit: v.unit, description: v.description } : {}), ...(l.p.unit === 'sqm' ? { description: `${v.w} × ${v.ht} m × ${v.n}` } : {}) }; }, { ok: 'Add' });

  const whole = l => !['metre', 'sqm'].includes(l.p.unit);
  // Number pad: the first digit after tapping a product replaces the 1, so "tap copy, 2, 5" is 25 copies.
  const key = k => {
    let q = k === 'C' ? 1 : k === '⌫' ? Math.floor(act.qty / 10) || 1 : fresh ? Number(k) : act.qty * 10 + Number(k);
    if (!q || q > 99999) return; fresh = k === 'C' || (k === '⌫' && act.qty < 10); act.qty = q; approvalId = null; drawCart(); cartEl.querySelector(`[data-key="${k}"]`)?.focus({ preventScroll: true });
  };
  const keypad = () => h('div.keys', h('p', 'How many? ', h('strong', act.p.name)), ['1', '2', '3', '4', '5', '⌫', '6', '7', '8', '9', '0', 'C'].map(k => h('button', { type: 'button', 'data-key': k, 'aria-label': k === 'C' ? 'Back to 1' : k === '⌫' ? 'Delete last digit' : k, onclick: () => key(k) }, k)));
  const changeFor = t => [...new Set([1000, 2000, ...[5000, 10000, 20000].map(n => Math.ceil(t / n) * n)])].filter(n => n > t).sort((a, b) => a - b).slice(0, 4);
  const lastSale = ({ s, ch, cash }) => h('div.last', { role: 'status' }, h('p.saleno', s.offline && !s.id ? badge('Saved on this device', 'ok') : payBadge(s.pay_status), ' ', s.sale_no), ch > 0 ? h('p.due', h('span', 'Give change'), h('strong', rand(ch))) : cash > 0 && changeFor(cash).length > 0 && [h('p.hint', 'Change to give'), changeFor(cash).map(n => h('div.row', h('span', `From ${rand(n).replace('.00', '')}`), h('strong', rand(n - cash))))], !!s.offline && !s.id && h('p.hint', 'It will be sent as soon as the connection returns.'), receiptButtons(s), h('button.pay.mob', { type: 'button', onclick: () => cartEl.classList.remove('open') }, 'Next customer'));

  function drawCart() {
    const n = cart.length;
    bar.replaceChildren(h('span', n ? `${n} item${n > 1 ? 's' : ''}` : 'Cart is empty'), h('strong', rand(total())), h('span', n ? 'View ▴' : ''));
    const setQty = (l, x) => { try { const q = parseNum(x); if (!(q > 0)) throw 0; if (whole(l) && !Number.isInteger(q)) throw 0; l.qty = q; act = l; fresh = true; approvalId = null; } catch { toast('Enter a valid quantity', true); } drawCart(); };
    cartEl.replaceChildren(
      h('div.carthead', h('h2', 'Current sale'), h('button.x.mob', { type: 'button', 'aria-label': 'Hide cart', onclick: () => cartEl.classList.remove('open') }, '×')),
      h('div.lines', n ? cart.map((l, i) => h('div.line', { class: l === act ? 'on' : '', onclick: e => { if (e.target.closest('button,input')) return; act = l; fresh = true; drawCart(); } }, h('div.lname', h('strong', l.p.name), l.description && h('small', l.description), h('small', `${rand(unit(l))} each`, l.unit !== null && !l.p.open_price && ` (list ${rand(listPrice(l))})`)), h('div.lqty', h('button', { type: 'button', 'aria-label': 'One less', onclick: () => l.qty > 1 && setQty(l, l.qty - 1) }, '−'), h('input', { value: l.qty, inputmode: 'decimal', 'aria-label': `Quantity of ${l.p.name}`, onfocus: e => e.target.select(), onchange: e => setQty(l, e.target.value) }), h('button', { type: 'button', 'aria-label': 'One more', onclick: () => setQty(l, l.qty + 1) }, '+')), h('div.ltot', rand(lineTotal(l)), h('button.linkish', { type: 'button', onclick: () => { cart.splice(i, 1); if (act === l) act = cart.at(-1) || null; fresh = true; approvalId = null; drawCart(); } }, 'Remove')))) : last ? lastSale(last) : h('p.empty', 'Tap a product to start.')),
      ...(act && whole(act) ? [keypad()] : []),
      h('div.cartfoot', h('div.row', h('span', 'Subtotal'), h('span', rand(sub()))), discount > 0 && h('div.row', h('span', 'Discount'), h('span', '−' + rand(discount))),
        h('div.row', h('span', 'Customer'), h('button.linkish', { type: 'button', onclick: async () => { if (customer) { customer = null; return drawCart(); } customer = await pickCustomer(); drawCart(); } }, customer ? `${customer.name} (remove)` : 'Add')),
        h('div.row.big', h('span', 'Total'), h('strong', rand(total()))),
        h('div.actions', ['cash', 'card'].map(m => h('button.pay', { type: 'button', disabled: !n || total() <= 0, onclick: e => busy(e.currentTarget, () => m === 'card' && state.cat.rules.card_ref_required ? checkout('card') : send([{ method: m, amount_cents: total(), reference: null, tendered_cents: null }])) }, m === 'cash' ? 'Cash' : 'Card'))),
        h('div.actions', btn('Discount', askDiscount, 'ghost small'), h('button.ghost.small', { type: 'button', disabled: !n, onclick: e => busy(e.currentTarget, () => checkout()) }, 'EFT, split or change'))));
  }
  async function askDiscount() {
    if (!cart.length) return toast('Add a product first', true); if (state.offline) return toast('Discounts need a connection', true);
    const r = await form('Discount or price change', [{ k: 'discount', label: 'Discount on the whole sale', type: 'money', value: discount || 0 }, ...cart.map((l, i) => !l.p.open_price && { k: 'u' + i, label: `Unit price: ${l.p.name}`, type: 'money', value: unit(l), help: `List price ${rand(listPrice(l))}` })], async v => { if (v.discount > sub()) throw new Error('Discount is larger than the sale'); return v; }, { ok: 'Apply', intro: 'Anything over your limit goes to a manager or the owner for approval.' });
    if (!r) return; discount = r.discount; cart.forEach((l, i) => { if (!l.p.open_price) l.unit = r['u' + i] === listPrice(l) ? null : r['u' + i]; }); approvalId = null; drawCart();
  }
  const items = () => cart.map(l => ({ product_id: l.p.id, qty: l.qty, description: l.description, ...(l.unit !== null ? { unit_cents: l.unit } : {}) }));

  async function checkout(method = 'cash') {
    const due = total(), pays = [];
    const body = h('div.paybody'), d = dialog('Take payment', body);
    const left = () => due - pays.reduce((a, p) => a + p.amount_cents, 0);
    const draw = () => {
      const amt = h('input', { inputmode: 'decimal', id: 'payamt', value: (left() / 100).toFixed(2), onfocus: e => e.target.select() }), rf = h('input', { id: 'payref', autocomplete: 'off' }), change = h('p.change', { 'aria-live': 'polite' });
      const upd = () => { let v = 0; try { v = parseMoney(amt.value) || 0; } catch { /* typing */ } change.textContent = method === 'cash' && v > left() ? `Change: ${rand(v - left())}` : v < left() ? `Still to pay after this: ${rand(left() - v)}` : ''; };
      amt.oninput = upd;
      const notes = [1000, 2000, 5000, 10000, 20000].filter(n => n > left()).slice(0, 4);
      const go = h('button.pay', { type: 'button', onclick: e => busy(e.currentTarget, async () => {
        const v = parseMoney(amt.value); if (!v) throw new Error('Enter the amount received');
        if (method !== 'cash' && v > left()) throw new Error('That is more than the amount due');
        if (method !== 'cash' && !rf.value.trim() && (method !== 'card' || state.cat.rules.card_ref_required)) { rf.focus(); throw new Error(method === 'card' ? 'Enter the reference from the Yoco slip' : 'Enter the payment reference'); }
        const p = { method, amount_cents: Math.min(v, left()), reference: rf.value.trim() || null, tendered_cents: method === 'cash' ? v : null };
        if (left() - p.amount_cents > 0) { pays.push(p); return draw(); }
        await send([...pays, p], false, d);
      }) }, 'Complete sale');
      fill(body, h('p.due', h('span', pays.length ? 'Still to pay' : 'Amount due'), h('strong', rand(left()))),
        pays.length > 0 && h('ul.paid', pays.map(p => h('li', `${METHOD[p.method]}: ${rand(p.amount_cents)}`))),
        h('div.methods', Object.entries(METHOD).map(([k, n]) => h('button', { type: 'button', 'aria-pressed': String(method === k), disabled: state.offline && !['cash', 'card'].includes(k), onclick: () => { method = k; draw(); } }, n))),
        h('div.field', h('label', { for: 'payamt' }, method === 'cash' ? 'Cash received' : 'Amount'), amt), method === 'cash' && notes.length > 0 && h('div.notes', notes.map(n => h('button', { type: 'button', onclick: () => { amt.value = (n / 100).toFixed(2); upd(); } }, rand(n).replace('.00', '')))),
        method !== 'cash' && h('div.field', h('label', { for: 'payref' }, method === 'card' ? 'Yoco slip reference' : 'Payment reference'), rf), method === 'eft' && h('p.hint', state.cat.rules.bank_details || 'Check the bank app for the money. A screenshot from the customer is not proof of payment.'), change,
        h('div.actions', customer && !state.offline && btn('Charge to account', () => send(pays, true, d), 'ghost'), go));
      upd(); (method === 'cash' ? amt : rf).focus();
    };
    draw();
  }
  // Nothing in the sale can change while it is being sent.
  const lock = on => { root.inert = on; };
  async function send(payments, on_account, d) {
    const due = total(), b = { client_ref: ref, items: items(), discount_cents: discount, customer_id: customer?.id, payments, on_account, approval_id: approvalId };
    let s; lock(true);
    try { try { s = await post('/sales', b); }
    catch (e) {
      if (e.code === 'approval') { d?.close(); lock(false); const a = await approval({ type: 'discount', items: b.items, discount_cents: discount }, { intro: 'This price or discount needs approval from a manager or the owner.' }); if (a) { approvalId = a.id; drawCart(); if (d) checkout(); toast('Approved. Take payment to finish.'); } return; }
      if (e.code !== 'offline') throw e;
      if (discount || on_account || customer || cart.some(l => l.unit !== null) || payments.some(p => !['cash', 'card'].includes(p.method))) throw new Error('You are offline. Only standard-price cash and card sales can be recorded until the connection returns.');
      const no = `OFF-${ref.slice(0, 6).toUpperCase()}`;
      saveQueue([...queue(), { body: { ...b, items: cart.map(l => ({ product_id: l.p.id, qty: l.qty, description: l.description, unit_cents: unit(l) })), offline: true, offline_no: no, occurred_at: new Date().toISOString(), session_id: state.me.session.id, offline_user_id: state.me.id }, total: due }]);
      s = { offline: true, sale_no: no, occurred_at: new Date().toISOString(), user_name: state.me.name, items: cart.map(l => ({ name: l.p.name, qty: l.qty, unit: l.p.unit, unit_cents: unit(l), line_cents: lineTotal(l) })), subtotal_cents: sub(), discount_cents: 0, total_cents: due, vat_cents: 0, vat_rate: 0, payments, balance_cents: 0, pay_status: 'paid' };
    }
    } finally { lock(false); }
    const ch = payments.reduce((a, p) => a + (p.tendered_cents ? p.tendered_cents - p.amount_cents : 0), 0);
    d?.close(); reset(); last = { s, ch, cash: payments.length === 1 && payments[0].method === 'cash' ? payments[0].amount_cents : 0 }; drawCart();
  }
  const root = h('section.pos', h('div.shelf', h('div.shelfhead', search, btn('Open drawer', noSale, 'ghost small')), tabs, tiles), cartEl, bar);
  draw(); drawCart();
  return root;
}
const noSale = () => form('Open cash drawer without a sale', [{ k: 'reason', label: 'Reason', ph: 'For example: change for a R200 note' }], async v => { await post('/drawer', v); toast('Recorded. Open the drawer now.'); }, { ok: 'Record', intro: 'Every opening without a sale is logged for the owner.' });

export function pickCustomer() {
  return new Promise(ok => {
    let r = null; const out = h('div.choices.scroll'), s = h('input', { type: 'search', placeholder: 'Name, phone or email', 'aria-label': 'Search customers' });
    const go = async () => { try { const l = await api('/customers?q=' + encodeURIComponent(s.value)); out.replaceChildren(...l.map(c => h('button', { type: 'button', onclick: () => { r = c; d.close(); } }, h('strong', c.name), h('span', [c.company, c.phone, c.owing > 0 && `owes ${rand(c.owing)}`].filter(Boolean).join(' · '))))); } catch (e) { toast(e.message, true); } };
    let t; s.oninput = () => { clearTimeout(t); t = setTimeout(go, 250); };
    const d = dialog('Choose a customer', [s, out, h('div.actions', btn('New customer', async () => { const c = await editCustomer(); if (c) { r = c; d.close(); } }))], { onclose: () => ok(r) }); go();
  });
}
export const editCustomer = c => form(c ? 'Edit customer' : 'New customer', [{ k: 'name', label: 'Name' }, { k: 'company', label: 'Company', req: false }, { k: 'phone', label: 'Phone', type: 'tel', req: false, half: true }, { k: 'email', label: 'Email', type: 'email', req: false, half: true }, { k: 'vat_no', label: 'VAT number', req: false }, can('approve') && { k: 'credit_limit_cents', label: 'Credit limit', type: 'money', value: 0 }, !c && { k: 'consent', type: 'check', label: 'The customer agreed to Tippy Print storing these details', help: 'POPIA: used only for their orders, payments and receipts.' }], async v => c ? api('/customers/' + c.id, { method: 'PUT', body: v }) : post('/customers', v), { vals: c });

// ---- Receipts
export function receipt(s, qr) {
  const b = state.cat?.business || s, vat = b.vat_registered && s.vat_cents > 0;
  return h('div.receipt', h('div.rlogo', h('img', { src: '/logo.png', alt: 'Tippy Print, Turning Point Group' }), b.business !== 'Tippy Print' && h('b', b.business)), h('p', b.address), (b.phone || b.email) && h('p', [b.phone, b.email].filter(Boolean).join(' · ')), b.reg_no && h('p', b.reg_no), vat && h('p', `VAT no. ${b.vat_no}`), b.demo && h('p', h('b', 'DEMONSTRATION – NOT A VALID RECEIPT')),
    h('h3', vat ? 'TAX INVOICE' : 'RECEIPT'), h('p', s.sale_no, s.offline_no && ` (${s.offline_no})`), h('p', whenFull(s.occurred_at || s.date)), s.user_name && h('p', `Served by ${s.user_name}`), s.customer_name && h('p', `Customer: ${s.customer_name}`),
    h('table', s.items.map(i => [h('tr', h('td', { colspan: 2 }, i.name, i.description && ` – ${i.description}`)), h('tr', h('td', `${num(i.qty)} ${UNIT[i.unit]} × ${rand(i.unit_cents)}`), h('td.r', rand(i.line_cents)))]),
      s.discount_cents > 0 && h('tr', h('td', 'Discount'), h('td.r', '−' + rand(s.discount_cents))), h('tr.tot', h('td', 'TOTAL'), h('td.r', rand(s.total_cents))), vat && h('tr', h('td', `Includes VAT at ${s.vat_rate}%`), h('td.r', rand(s.vat_cents))),
      (s.payments || []).map(p => h('tr', h('td', p.amount_cents < 0 ? `Refund: ${METHOD[p.method]}` : METHOD[p.method]), h('td.r', rand(p.amount_cents)))), (s.payments || []).filter(p => p.tendered_cents > p.amount_cents).map(p => h('tr', h('td', 'Change given'), h('td.r', rand(p.tendered_cents - p.amount_cents)))), s.balance_cents > 0 && h('tr.tot', h('td', 'STILL OWING'), h('td.r', rand(s.balance_cents)))),
    ['cancelled', 'refunded'].includes(s.pay_status) && h('h3', s.pay_status.toUpperCase()), qr && [h('img', { src: qr, alt: 'QR code to verify this receipt' }), h('p', 'Scan to check this receipt is genuine')], !!s.offline && !s.id && h('p', 'Issued offline. Keep this slip as proof of purchase.'), b.footer && h('p', b.footer), h('p', 'No receipt? Ask for one with every purchase.'));
}
export const printReceipt = async s => { const qr = s.id ? (await api(`/sales/${s.id}/qr`)).qr : null; printNode(receipt(s, qr), 'p-receipt'); };
export const receiptButtons = s => h('div.actions.wrap', btn('Print receipt', () => printReceipt(s), 'ghost'), s.verify_url && [btn('WhatsApp', () => { const p = (s.customer_phone || '').replace(/\D/g, '').replace(/^0/, '27'); window.open(`https://wa.me/${p}?text=${encodeURIComponent(`Thank you for supporting Tippy Print. Receipt ${s.sale_no}, total ${rand(s.total_cents)}: ${s.verify_url}`)}`, '_blank', 'noopener'); }, 'ghost'), btn('Email', () => form('Email receipt', [{ k: 'email', label: 'Email address', type: 'email', value: s.customer_email }], async v => { await post(`/sales/${s.id}/email`, v); toast('Receipt is on its way'); }, { ok: 'Send' }), 'ghost')]);

// ---- Transactions
export async function salesView(q) {
  const f = new URLSearchParams(q), t = state.me.today; if (!f.has('from') && !f.has('customer_id') && !f.has('status') && !f.has('q')) { f.set('from', t); f.set('to', t); }
  const go = (k, v) => { v ? f.set(k, v) : f.delete(k); location.hash = '#/sales?' + f; };
  const rows = await api('/sales?' + f);
  const flt = h('div.filters', h('input', { type: 'search', placeholder: 'Number, customer, reference', 'aria-label': 'Search', value: f.get('q') || '', onchange: e => go('q', e.target.value) }), h('label', 'From ', h('input', { type: 'date', value: f.get('from') || '', onchange: e => go('from', e.target.value) })), h('label', 'To ', h('input', { type: 'date', value: f.get('to') || '', onchange: e => go('to', e.target.value) })),
    can('history') && h('select', { 'aria-label': 'Employee', onchange: e => go('user_id', e.target.value) }, h('option', { value: '' }, 'All employees'), state.cat.staff.map(u => h('option', { value: u.id, selected: String(u.id) === f.get('user_id') }, u.name))),
    h('select', { 'aria-label': 'Status', onchange: e => go('status', e.target.value) }, [['', 'All statuses'], ['owing', 'Money owing'], ['discounted', 'Discounted'], ['refunded', 'Refunded'], ['cancelled', 'Cancelled']].map(([v, l]) => h('option', { value: v, selected: (f.get('status') || '') === v }, l))));
  const extra = ['product_id', 'machine_id', 'method', 'session_id'].filter(k => f.has(k));
  return page('Transactions', flt, extra.length > 0 && h('p', 'Filtered by ', words(extra.join(', ').replaceAll('_id', '')), '. ', link('Clear', '#/sales')), h('p.sum', `${rows.length} transaction${rows.length === 1 ? '' : 's'}${rows.length === 300 ? ' (latest 300)' : ''}, ${rand(rows.filter(r => r.status !== 'cancelled').reduce((a, r) => a + r.total_cents - r.refunded_cents, 0))} net`),
    table([{ t: 'Number', v: s => [h('strong', s.sale_no), s.offline ? badge('Offline') : ''] }, { t: 'Time', v: s => when(s.occurred_at) }, { t: 'Items', v: s => s.items, cls: 'clip' }, { t: 'Employee', v: s => s.user_name }, { t: 'Customer', v: s => s.customer_name || '' }, { t: 'Paid by', v: s => (s.methods || 'account').split(',').map(m => ({ eft: 'EFT' })[m] || words(m)).join(', ') }, { t: 'Total', r: 1, v: s => rand(s.total_cents) }, { t: 'Status', v: s => payBadge(s.pay_status) }], rows, { onrow: s => location.hash = '#/sale/' + s.id, empty: 'No transactions match.' }));
}
export async function takePayment(s, after) {
  const ok = await form(`Payment on ${s.sale_no}`, [{ k: 'method', label: 'Paid by', type: 'select', opts: Object.entries(METHOD) }, { k: 'amount_cents', label: 'Amount', type: 'money', value: s.balance_cents, help: `Owing: ${rand(s.balance_cents)}` }, { k: 'reference', label: 'Reference', req: false, help: 'Needed for card, EFT and online payments.' }], v => post(`/sales/${s.sale_id || s.id}/pay`, { ...v, client_ref: uuid() }), { ok: 'Record payment' });
  if (ok) { toast('Payment recorded'); after(ok); }
}
export async function saleView(id, _, reload) {
  const s = await api('/sales/' + id), open = s.status !== 'cancelled' && s.pay_status !== 'refunded';
  const same = state.me.session?.id === s.session_id;
  return page(s.sale_no, [receiptButtons(s)], h('div.cols', h('div.panel', h('p', payBadge(s.pay_status), s.offline ? badge('Recorded offline', 'warn') : ''), h('dl', dl({ Date: whenFull(s.occurred_at), Employee: s.user_name, Customer: s.customer_id && link(s.customer_name, '#/customer/' + s.customer_id), Job: s.job_id && link(s.job_no, '#/job/' + s.job_id), 'Cancelled because': s.cancel_reason })),
    table([{ t: 'Item', v: i => [i.name, i.description && h('small', i.description), i.machine && h('small', i.machine)] }, { t: 'Qty', r: 1, v: i => `${num(i.qty)} ${UNIT[i.unit]}` }, { t: 'Price', r: 1, v: i => [rand(i.unit_cents), i.list_cents !== null && i.list_cents !== i.unit_cents && h('small', `list ${rand(i.list_cents)}`)] }, { t: 'Total', r: 1, v: i => rand(i.line_cents) }], s.items),
    h('div.totals', s.discount_cents > 0 && h('div.row', h('span', 'Discount'), h('span', '−' + rand(s.discount_cents))), h('div.row.big', h('span', 'Total'), h('strong', rand(s.total_cents))), s.refunded_cents > 0 && h('div.row', h('span', 'Refunded / credited'), h('span', '−' + rand(s.refunded_cents))), h('div.row', h('span', 'Paid'), h('span', rand(s.paid_cents))), s.balance_cents > 0 && h('div.row', h('strong', 'Owing'), h('strong', rand(s.balance_cents)))),
    open && h('div.actions.wrap', s.balance_cents > 0 && btn('Take payment', () => takePayment(s, reload)), btn('Request refund', async () => { const v = await form(`Refund on ${s.sale_no}`, [{ k: 'method', label: 'Refund by', type: 'select', opts: [...Object.entries(METHOD), ['credit', 'Credit note (reduce what is owed)']] }, { k: 'amount_cents', label: 'Amount', type: 'money', value: s.paid_cents || s.balance_cents }, { k: 'reason', label: 'Reason', type: 'area' }], async v => v, { ok: 'Request refund' }); if (v && await approval({ type: 'refund', sale_id: s.id, ...v }, { reason: v.reason })) { toast('Refund recorded'); reload(); } }, 'ghost'), btn(same ? 'Request cancellation' : 'Reverse this sale', async () => { const v = await form(`Cancel ${s.sale_no}`, [{ k: 'restock', type: 'check', label: 'Unused goods went back into stock' }, { k: 'reason', label: 'Reason', type: 'area' }], async v => v, { ok: 'Request cancellation', intro: 'The sale stays on record, marked as cancelled. Any printing done for it will show as unaccounted for unless it is logged.' }); if (v && await approval({ type: 'cancel', sale_id: s.id, restock: v.restock }, { reason: v.reason })) { toast('Sale cancelled'); reload(); } }, 'ghost danger'))),
    h('div', h('div.panel', h('h2', 'Payments'), table([{ t: 'When', v: p => when(p.created_at) }, { t: 'Method', v: p => [METHOD[p.method], h('small', words(p.kind))] }, { t: 'Reference', v: p => [p.reference, ['eft', 'online'].includes(p.method) && p.amount_cents > 0 && badge(p.verified_at ? 'Verified' : 'Not verified', p.verified_at ? 'ok' : 'warn')] }, { t: 'Taken by', v: p => p.user_name }, { t: 'Amount', r: 1, v: p => rand(p.amount_cents) }], s.payments, { empty: 'No payment yet.' }), s.refunds.map(r => h('p', `${rand(r.amount_cents)} refunded: ${r.reason}. Requested by ${r.requested_name}, approved by ${r.approved_name}.`))),
      s.audit && h('div.panel', h('h2', 'History'), h('ul.timeline', s.audit.map(a => h('li', h('span', when(a.at)), ' ', words(a.action.replace('.', ' ')), ' by ', a.username)))))));
}
export const dl = o => Object.entries(o).filter(([, v]) => v).map(([k, v]) => [h('dt', k), h('dd', v)]);
