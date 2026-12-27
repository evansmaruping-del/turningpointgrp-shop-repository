import { $, api, btn, busy, can, fields, form, h, link, page, post, state, toast } from './core.js';
import { posView, queue, saleView, salesView, sync } from './pos.js';
import { closeView, productionView, sessionView, tillView } from './till.js';
import { customerView, customersView, jobForm, jobView, jobsView, scanDialog, scanRoute } from './jobs.js';
import * as A from './admin.js';

const NAV = [ // hash, label, permission, group
  ['pos', 'Sell', 'sale', 1], ['till', 'Till', 'session', 1], ['jobs', 'Jobs', 'job.view', 1], ['production', 'Print log', 'waste', 1], ['sales', 'Transactions', 'sale', 1], ['customers', 'Customers', 'customer', 1], ['stock', 'Stock', 'stock.view', 1],
  ['dashboard', 'Dashboard', 'dashboard', 0], ['approvals', 'Approvals', 'approve', 0], ['alerts', 'Alerts', 'exception', 0], ['payments', 'Verify EFTs', 'report', 2], ['reports', 'Reports', 'report', 2], ['products', 'Products', 'product', 2], ['machines', 'Machines', 'machine', 2], ['users', 'Employees', 'users', 2], ['audit', 'Audit trail', 'audit', 2], ['settings', 'Settings', 'settings', 2],
];
const ROUTES = { pos: posView, till: tillView, close: closeView, session: sessionView, production: productionView, jobs: jobsView, job: jobView, 'job-new': () => jobForm(), 'job-edit': id => jobForm(Number(id)), scan: scanRoute, sales: salesView, sale: saleView, customers: customersView, customer: customerView, stock: A.stockView, dashboard: A.dashboardView, approvals: A.approvalsView, alerts: A.alertsView, payments: A.paymentsView, reports: A.reportsView, products: A.productsView, machines: A.machinesView, users: A.usersView, audit: A.auditView, settings: A.settingsView, account: A.accountView };
const home = () => can('dashboard') ? 'dashboard' : can('sale') ? 'pos' : can('job.view') ? 'jobs' : 'account';
const logo = () => h('div.logo', h('img', { src: '/logo.png', alt: 'Tippy Print, Turning Point Group' }));

async function loadMe() {
  try { state.me = await api('/me'); state.cat = state.me.must_change ? null : await api('/catalogue'); localStorage.setItem('tp-cache', JSON.stringify({ me: state.me, cat: state.cat, at: Date.now() })); return true; }
  catch (e) {
    if (e.code === 'offline') { const c = JSON.parse(localStorage.getItem('tp-cache') || 'null'); if (c?.cat && Date.now() - c.at < 16 * 36e5) { state.me = c.me; state.cat = c.cat; return true; } }
    if (e.status === 401) { localStorage.removeItem('tp-cache'); state.me = null; } return false;
  }
}
let seq = 0;
async function render(poll) {
  const my = ++seq, main = $('#main'); if (!state.me) return signin();
  shell(); let raw = location.hash.replace(/^#\/?/, ''); if (state.me.must_change) raw = 'account'; if (!raw) raw = home();
  const [path, q = ''] = raw.split('?'), [name, id] = path.split('/');
  document.querySelectorAll('nav a').forEach(a => a.setAttribute('aria-current', a.dataset.k === name ? 'page' : 'false')); $('#menu')?.classList.remove('open');
  if (!poll) main.classList.add('loading');
  const reload = async full => { if (full) await loadMe(); await render(); };
  let v;
  try { const f = ROUTES[name]; v = f ? await f(id ?? q, poll === true, reload) : page('Page not found', link('Go home', '#/')); if (id === undefined && q && f === undefined) v = page('Page not found'); }
  catch (e) { v = page(e.code === 'offline' ? 'You are offline' : 'This page could not open', h('p', e.message), e.code === 'offline' && can('sale') && h('p', 'You can still record standard cash and card sales.'), h('div.actions.left', btn('Try again', () => render(), 'ghost'), can('sale') && link('Go to Sell', '#/pos', 'button'))); if (!e.status && e.code !== 'offline') console.error(e); }
  if (my !== seq) return; main.classList.remove('loading'); const y = scrollY; main.replaceChildren(v); if (poll) scrollTo(0, y); else { scrollTo(0, 0); $('h1', main)?.setAttribute('tabindex', '-1'); }
  document.title = `${$('h1', main)?.textContent || 'Sell'} – Tippy Print`;
}
function shell() {
  const m = state.me, items = NAV.filter(n => can(n[2])), n = k => k === 'approvals' ? m.pending : k === 'alerts' ? m.alerts : 0;
  const a = ([k, l]) => h('a', { href: '#/' + k, 'data-k': k }, l, n(k) > 0 && h('span.count', n(k)));
  const mgmt = can('dashboard'), quick = mgmt ? items.filter(i => ['dashboard', 'approvals', 'alerts', 'pos'].includes(i[0])).sort((x, y) => x[3] - y[3]) : items.slice(0, 4);
  $('#side').replaceChildren(logo(), h('nav', { 'aria-label': 'Main' }, items.filter(i => i[3] === 0).map(a), mgmt && h('hr'), items.filter(i => i[3] === 1).map(a), mgmt && h('hr'), items.filter(i => i[3] === 2).map(a)), h('div.who', h('strong', m.name), h('span', m.role), h('a', { href: '#/account', 'data-k': 'account' }, 'My account'), h('a', { href: '/guide.html', target: '_blank' }, 'Staff guide'), h('button.linkish', { type: 'button', onclick: signout }, 'Sign out')));
  $('#tabs').replaceChildren(...quick.map(a), h('button', { type: 'button', onclick: () => $('#side').classList.toggle('open'), id: 'menu' }, 'Menu'));
  $('#side').classList.remove('open'); $('#side').hidden = $('#tabs').hidden = false; document.body.classList.remove('out'); net();
}
function net() {
  const q = queue(), bad = q.filter(x => x.error), b = $('#banner'), parts = [];
  if (state.me?.demo) parts.push(h('div.demo', 'Demonstration data. Nothing here is real.'));
  if (state.offline) parts.push(h('div.off', 'No connection. Standard cash and card sales still work and will be sent later.'));
  if (q.length) parts.push(h('div.off', `${q.length} offline sale${q.length > 1 ? 's' : ''} waiting to be sent.`, bad.length > 0 && ` ${bad[0].error}`, ' ', h('button.linkish', { type: 'button', onclick: () => sync(true) }, 'Send now')));
  b.replaceChildren(...parts); document.documentElement.style.setProperty('--bh', `${b.offsetHeight}px`);
}
async function signout() { if (queue().length && !confirm(`${queue().length} offline sale(s) are still on this device. They will be sent when a cashier signs in here again. Sign out?`)) return; try { await post('/logout'); } catch { toast('Could not reach the server. This device is signed out here; the server session ends by itself.', true); } localStorage.removeItem('tp-cache'); state.me = null; location.hash = '#/'; signin(); }

async function signin() {
  const main = $('#main'); $('#side').hidden = $('#tabs').hidden = true; document.body.classList.add('out'); main.classList.remove('loading'); let st = {};
  document.querySelectorAll('dialog').forEach(d => d.close());
  try { st = await api('/status'); } catch { /* shown below */ } state.me = null; net();
  const setup = st.setup, f = setup ? fields([{ k: 'setup_code', label: 'Setup code', help: 'Shown in the server log when the system starts.' }, { k: 'name', label: 'Your full name', auto: 'name' }, { k: 'username', label: 'Choose a username', auto: 'username' }, { k: 'password', label: 'Choose a password', type: 'password', auto: 'new-password', help: 'At least 10 characters.' }]) : fields([{ k: 'username', label: 'Username', auto: 'username' }, { k: 'password', label: 'Password', type: 'password', auto: 'current-password' }]);
  const b = h('button', { type: 'submit' }, setup ? 'Create owner account' : 'Sign in');
  const go = async body => { try { return await post('/login', body); } catch (e) { if (e.code !== 'totp') throw e; const c = await form('Two-step sign-in', [{ k: 'code', label: '6-digit code from your authenticator app', auto: 'one-time-code' }], v => post('/login', { ...body, ...v }), { ok: 'Sign in' }); return c; } };
  main.replaceChildren(h('div.signin', logo(), h('form.panel', { novalidate: true, onsubmit: e => { e.preventDefault(); busy(b, async () => { const v = f.read(); if (setup) await post('/setup', v); if (!await go({ username: v.username, password: v.password })) return; await loadMe(); location.hash = '#/'; await render(); sync(); }); } }, h('h1', setup ? 'Set up Tippy Print' : 'Sign in'), st.demo && h('p.hint', 'Demonstration system. Logins are listed in the README.'), state.offline && h('p.callout', 'No connection to the server.'), f.nodes, h('div.actions', b)), h('p.hint', 'A division of Turning Point Group')));
}
window.addEventListener('hashchange', () => render());
window.addEventListener('tp-net', net);
window.addEventListener('tp-signout', () => { if (state.me) { localStorage.removeItem('tp-cache'); toast('You were signed out. Sign in again.', true); signin(); } });
window.addEventListener('online', () => sync());
setInterval(async () => {
  if (!state.me || document.hidden) return; if (state.offline) { try { await api('/status', { poll: true }); } catch { return; } } sync();
  if (document.querySelector('dialog')) return;
  if (location.hash.startsWith('#/dashboard') || (!location.hash.replace(/^#\/?/, '') && can('dashboard'))) { try { const me = await api('/me', { poll: true }); Object.assign(state.me, me); render(true); } catch { /* next time */ } }
  else if (can('approve')) { try { const me = await api('/me', { poll: true }); if (me.pending !== state.me.pending || me.alerts !== state.me.alerts) { if (me.pending > state.me.pending) toast('New approval request'); Object.assign(state.me, me); const k = document.querySelector('nav a[aria-current=page]')?.dataset.k; shell(); document.querySelectorAll(`a[data-k="${k}"]`).forEach(a => a.setAttribute('aria-current', 'page')); } } catch { /* next time */ } }
}, 20000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
(async () => { await loadMe(); await render(); sync(); })();
