// Shared helpers: DOM building (text only, so stored text can never run as code), API calls, forms, dialogs.
export const state = { me: null, cat: null, offline: false };

export function h(sel, props, ...kids) {
  if (props === null || typeof props !== 'object' || props instanceof Node || Array.isArray(props)) { if (props !== undefined) kids.unshift(props); props = {}; }
  const [tag, ...cls] = sel.split('.'), el = document.createElement(tag || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, x] of Object.entries(props)) {
    if (x === undefined || x === null || x === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), x); else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = x; else if (k === 'class') el.className += ' ' + x; else el.setAttribute(k, x === true ? '' : x);
  }
  for (const c of kids.flat(3)) if (c !== null && c !== undefined && c !== false && c !== '') el.append(c instanceof Node ? c : String(c));
  return el;
}
export const fill = (el, ...kids) => { el.replaceChildren(...kids.flat(3).filter(c => c !== null && c !== undefined && c !== false && c !== '')); return el; };
export const $ = (s, r = document) => r.querySelector(s);
export const can = p => !!state.me?.perms.includes(p);
export const rand = c => c === null || c === undefined ? '–' : (c < 0 ? '−' : '') + 'R ' + (Math.abs(Math.round(c)) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
export const num = n => n === null || n === undefined ? '–' : String(Math.round(n * 1000) / 1000).replace(/\B(?=(\d{3})+(?!\d))(?<!\.\d*)/g, '\u00a0');
export const parseMoney = s => { s = String(s ?? '').replace(/[R\s\u00a0]/gi, '').replace(',', '.'); if (s === '') return null; if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('Enter an amount such as 25 or 25.50'); return Math.round(Number(s) * 100); };
export const parseNum = s => { s = String(s ?? '').replace(/[\s\u00a0]/g, '').replace(',', '.'); if (s === '') return null; const n = Number(s); if (!Number.isFinite(n)) throw new Error('Enter a number'); return n; };
const TZ = 'Africa/Johannesburg';
export const when = d => d ? new Date(d).toLocaleString('en-ZA', { timeZone: TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
export const whenFull = d => new Date(d).toLocaleString('en-ZA', { timeZone: TZ, day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export const day = d => d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-ZA', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric' }) : '';
export const words = s => { s = String(s || '').replaceAll('_', ' '); return s.charAt(0).toUpperCase() + s.slice(1); };
export const METHOD = { cash: 'Cash', card: 'Card (Yoco)', eft: 'EFT', online: 'Online' };
export const UNIT = { page: 'page', item: 'item', metre: 'm', sqm: 'm²', sheet: 'sheet', design: 'design', job: 'job', print: 'print' };
export const uuid = () => crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');

export class ApiError extends Error { constructor(m, status, code) { super(m); this.status = status; this.code = code; } }
export async function api(path, { method = 'GET', body, poll, raw } = {}) {
  let r;
  try {
    r = await fetch('/api' + path, { method, credentials: 'same-origin', headers: { 'x-tippy': '1', ...(poll ? { 'x-poll': '1' } : {}), ...(raw ? {} : body ? { 'content-type': 'application/json' } : {}) }, body: raw || (body ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(raw ? 120000 : 20000) });
  } catch { setOffline(true); throw new ApiError('No connection to the server', 0, 'offline'); }
  if ([502, 503, 504].includes(r.status)) { setOffline(true); throw new ApiError('The server is not available', 0, 'offline'); }
  setOffline(false);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 401 && j.code === 'signin' && state.me) window.dispatchEvent(new Event('tp-signout')); throw new ApiError(j.error || 'Something went wrong', r.status, j.code); }
  return j;
}
export const post = (p, body = {}) => api(p, { method: 'POST', body });
export const put = (p, body = {}) => api(p, { method: 'PUT', body });
function setOffline(x) { if (state.offline !== x) { state.offline = x; window.dispatchEvent(new Event('tp-net')); } }

export function toast(msg, bad) { const t = h('div.toast', { class: bad ? 'bad' : '', role: bad ? 'alert' : 'status' }, msg); $('#toasts').append(t); setTimeout(() => t.remove(), bad ? 7000 : 3500); }
export async function busy(btn, fn) { if (btn?.disabled) return; if (btn) btn.disabled = true; try { return await fn(); } catch (e) { toast(e.message, true); if (!(e instanceof ApiError) && !/^(Enter|Add|Choose|Give|Tick)/.test(e.message)) console.error(e); } finally { if (btn) btn.disabled = false; } }
export const btn = (label, fn, cls = '') => h('button', { type: 'button', class: cls, onclick: e => busy(e.currentTarget, () => fn(e)) }, label);
export const link = (label, href, cls = '') => h('a', { href, class: cls }, label);
export const badge = (t, kind = '') => h('span.badge', { class: kind }, t);
const PAY = { paid: 'ok', 'part paid': 'warn', unpaid: 'bad', cancelled: 'bad', refunded: 'warn', 'part refunded': 'warn' };
export const payBadge = s => badge(words(s), PAY[s]);

export function table(cols, rows, { empty = 'Nothing here yet.', onrow, foot } = {}) {
  if (!rows.length) return h('p.empty', empty);
  return h('div.tablewrap', h('table', h('thead', h('tr', cols.map(c => h('th', { class: c.r ? 'r' : '', scope: 'col' }, c.t)))),
    h('tbody', rows.map(x => h('tr', { class: onrow ? 'click' : '', tabindex: onrow ? 0 : null, onclick: onrow ? e => { if (!e.target.closest('button,a,input')) onrow(x); } : null, onkeydown: onrow ? e => { if (e.key === 'Enter' && e.target === e.currentTarget) onrow(x); } : null }, cols.map(c => h('td', { class: (c.r ? 'r ' : '') + (c.cls || '') }, c.v(x)))))),
    foot && h('tfoot', h('tr', foot.map((x, i) => h('td', { class: cols[i].r ? 'r' : '' }, x))))));
}

// ---- Dialogs and forms
export function dialog(title, content, { wide, onclose } = {}) {
  const d = h('dialog', { class: wide ? 'wide' : '', 'aria-label': title }, h('header', h('h2', title), h('button.x', { type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, '×')), h('div.body', content));
  d.addEventListener('close', () => { d.remove(); onclose?.(); });
  document.body.append(d); d.showModal(); return d;
}
export const ask = (title, text, yes = 'Continue') => new Promise(ok => { let r = false; const d = dialog(title, [h('p', text), h('div.actions', btn('Go back', () => d.close(), 'ghost'), btn(yes, () => { r = true; d.close(); }))], { onclose: () => ok(r) }); });

// Field types: text money num select check area date time password email tel
export function fields(spec, vals = {}) {
  const els = {};
  const nodes = spec.filter(Boolean).map(f => {
    if (f.node) return f.node;
    const x = vals[f.k] ?? f.value, id = 'f' + Math.random().toString(36).slice(2);
    let i;
    if (f.type === 'select') i = h('select', { id }, f.opts.map(([v, l]) => h('option', { value: String(v ?? ''), selected: String(v ?? '') === String(x ?? '') }, l)));
    else if (f.type === 'area') i = h('textarea', { id, rows: f.rows || 3, value: x ?? '' });
    else if (f.type === 'check') i = h('input', { id, type: 'checkbox', checked: !!x });
    else i = h('input', { id, type: ({ money: 'text', num: 'text' })[f.type] || f.type || 'text', inputmode: ['money', 'num'].includes(f.type) ? 'decimal' : null, value: f.type === 'money' ? (x === null || x === undefined ? '' : (x / 100).toFixed(2)) : x ?? '', autocomplete: f.auto || 'off', placeholder: f.ph });
    if (f.onchange) i.addEventListener('change', () => f.onchange(i));
    els[f.k] = [i, f];
    return f.type === 'check' ? h('label.check', i, h('span', f.label, f.help && h('small', f.help))) : h('div.field', { class: f.half ? 'half' : '' }, h('label', { for: id }, f.label, f.req === false && h('em', ' optional')), i, f.help && h('small', f.help));
  });
  const read = () => Object.fromEntries(Object.entries(els).map(([k, [i, f]]) => {
    try {
      const raw = f.type === 'check' ? i.checked : i.value;
      let v = f.type === 'check' ? raw : f.type === 'money' ? parseMoney(raw) : f.type === 'num' ? parseNum(raw) : f.type === 'select' && f.num ? (raw === '' ? null : Number(raw)) : f.type === 'password' ? raw : raw.trim();
      if (f.req !== false && f.type !== 'check' && (v === '' || v === null)) throw new Error(`Enter: ${f.label}`);
      if (f.req === false && v === '') v = null;
      return [k, v];
    } catch (e) { i.focus(); throw e.message.startsWith('Enter:') ? e : new Error(`${f.label}: ${e.message}`); }
  }));
  return { nodes: h('div.fields', nodes), read, input: k => els[k][0] };
}
export function form(title, spec, save, { vals, ok = 'Save', intro, wide } = {}) {
  return new Promise(done => {
    let out = null; const f = fields(spec, vals), b = h('button', { type: 'submit' }, ok);
    const d = dialog(title, h('form', { novalidate: true, onsubmit: e => { e.preventDefault(); busy(b, async () => { out = (await save(f.read())) ?? true; d.close(); }); } }, intro && h('p', intro), f.nodes, h('div.actions', btn('Cancel', () => d.close(), 'ghost'), b)), { wide, onclose: () => done(out) });
  });
}

// Shrinks photos on the device before upload, to save mobile data.
export async function upload(file, purpose) {
  let blob = file, name = file.name || 'photo.jpg';
  if (purpose !== 'artwork' && file.type.startsWith('image/')) {
    try { const b = await createImageBitmap(file, { imageOrientation: 'from-image' }), s = Math.min(1, 1600 / Math.max(b.width, b.height)), c = h('canvas', { width: Math.round(b.width * s), height: Math.round(b.height * s) }); c.getContext('2d').drawImage(b, 0, 0, c.width, c.height); blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82)) || file; name = name.replace(/\.\w+$/, '') + '.jpg'; } catch { /* send the original */ }
  }
  return api(`/files?purpose=${purpose}&name=${encodeURIComponent(name)}`, { method: 'POST', raw: blob });
}
export function photoInput(label, purpose, onid, text = 'Add photo') {
  const st = h('span.pstate', text === 'Other photo' ? '' : 'No photo'), i = h('input', { type: 'file', accept: 'image/*,application/pdf', 'aria-label': label, onchange: async () => { const f = i.files[0]; if (!f) return; st.textContent = 'Uploading…'; try { const r = await upload(f, purpose); onid(r.id, f); st.textContent = '✓ Photo added'; st.className = 'pstate ok'; } catch (e) { onid(null); st.textContent = e.message; st.className = 'pstate bad'; } } });
  return h('label.photo', h('span.btnlike', text), i, st);
}

// ---- Approvals: ask remotely, or let a manager authorise at this screen.
export async function approval(body, { title = 'Approval needed', intro, reason: given } = {}) {
  let reason = given;
  if (!reason) { const r = await form(title, [{ k: 'reason', label: 'Reason', type: 'area' }], async v => v, { ok: 'Send request', intro }); if (!r) return null; reason = r.reason; }
  let a; try { a = await post('/approvals', { ...body, reason }); } catch (e) { toast(e.message, true); return null; }
  if (['approved', 'used'].includes(a.status)) return a;
  return new Promise(done => {
    let res = null, timer;
    const f = fields([{ k: 'username', label: 'Manager username' }, { k: 'password', label: 'Password', type: 'password' }, { k: 'code', label: 'Authenticator code', req: false, help: 'Only if two-step sign-in is on.' }]);
    const b = h('button', { type: 'submit' }, 'Authorise');
    const d = dialog('Waiting for approval', [h('p.wait', a.summary), h('p', 'The owner and managers can approve this from their phones. This screen updates by itself.'), h('details', h('summary', 'A manager is here now'), h('form', { onsubmit: e => { e.preventDefault(); busy(b, async () => { const v = f.read(); const r = await post(`/approvals/${a.id}/decide`, { ...v, approve: true }); res = { ...a, status: r.status }; d.close(); }); } }, f.nodes, h('div.actions', b))), h('div.actions', btn('Close and wait', () => d.close(), 'ghost'))], { onclose: () => { clearInterval(timer); done(res); } });
    timer = setInterval(async () => { try { const r = await api('/approvals/' + a.id, { poll: true }); if (['approved', 'used'].includes(r.status)) { res = { ...a, status: r.status }; toast('Approved'); d.close(); } if (r.status === 'rejected') { toast('Request declined' + (r.decision_note ? ': ' + r.decision_note : ''), true); d.close(); } } catch { /* keep waiting */ } }, 3000);
  });
}
export function printNode(node, kind) { const p = $('#print'); p.className = kind; p.replaceChildren(node); const go = () => window.print(); const imgs = [...p.querySelectorAll('img')]; Promise.all(imgs.map(i => i.decode().catch(() => {}))).then(go); }
export const page = (title, ...kids) => h('section.page', h('div.head', h('h1', title), ...(Array.isArray(kids[0]) ? [h('div.headact', kids.shift())] : [])), kids);
