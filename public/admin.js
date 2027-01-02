import { mount3DViewer, MODEL_3D_GROUPS } from '/engine3d.js?v=20261229-pbr';
import { mountRealMap, mountFleetMap } from '/realmap.js?v=20270102-fleet2';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const root = $('#admin-root');
const modalRoot = $('#admin-modal-root');

const state = {
  token: localStorage.getItem('shopnex-admin-token') || '',
  user: null,
  tab: 'overview',
  lastIssuedCreds: null,
  productSearch: '',
  productCategory: '',
  productApprovalFilter: '',
  userRoleFilter: 'all',
  userSearch: '',
  orderStatusFilter: 'ALL',
  orderSearch: '',
};

let toastTimer;
let active3D = null;

const money = (v) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(v) || 0);
const esc = (v = '') => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const formatDate = (v) => {
  const s = String(v || '');
  return new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`).toLocaleDateString('en-IN');
};

function showToast(msg) {
  const el = $('#admin-toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/admin/login') && !path.startsWith('/api/admin/bootstrap')) {
      logout(false);
    }
    const fallbackMsg = res.status >= 502 ? 'Server is waking up or temporarily busy. Please retry in a few seconds.' : 'Request failed.';
    throw new Error(data.error || fallbackMsg);
  }
  return data;
}

function setAdminSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem('shopnex-admin-token', token);
}

function logout(callApi = true) {
  if (callApi && state.token) {
    fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${state.token}` } }).catch(() => {});
  }
  state.token = '';
  state.user = null;
  localStorage.removeItem('shopnex-admin-token');
  closeModal();
  init();
}

function openModal(html, wide = false) {
  closeModal(false);
  modalRoot.innerHTML = `<div class="overlay" id="admin-overlay"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  $('#admin-overlay').addEventListener('click', (e) => { if (e.target.id === 'admin-overlay') closeModal(); });
  $('.close-btn', modalRoot)?.addEventListener('click', () => closeModal());
}

function closeModal(clear = true) {
  if (active3D) { active3D.destroy(); active3D = null; }
  if (clear) modalRoot.innerHTML = '';
}

function generatePassword(len = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789@#';
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, n => chars[n % chars.length]).join('');
}

async function init() {
  if (state.token) {
    try {
      const me = await api('/api/auth/me');
      if (me.user.role === 'admin') {
        state.user = me.user;
        renderShell();
        return;
      }
      logout(false);
      return;
    } catch {
      state.token = '';
      localStorage.removeItem('shopnex-admin-token');
    }
  }

  const status = await api('/api/admin/status');
  renderAuthScreen(status.needsBootstrap);
}

function renderAuthScreen(needsBootstrap) {
  root.innerHTML = `
    <div class="admin-auth-shell">
      <div class="admin-auth-card">
        <div class="admin-auth-left">
          <div>
            <span class="admin-badge"><img src="/favicon.svg?v=20261219-logo2" alt="" style="width:16px;height:16px;border-radius:4px" /> SHOPNEX ADMIN COMMAND CENTER</span>
            <h1>${needsBootstrap ? 'Initialize Super Admin' : 'Store Operations & Staff Control'}</h1>
            <p>${needsBootstrap
              ? 'No demo accounts exist. Create your private Super Admin credentials to unlock full product, order, and staff management.'
              : 'Dedicated control center separated from the storefront. Sign in with your Administrator account to manage inventory, orders, sellers, and managers.'}</p>
            <div class="admin-auth-3d" id="admin-auth-3d"></div>
          </div>
          <ul class="admin-auth-list">
            <li>✓ Full catalog &amp; 3D product inventory control</li>
            <li>✓ Create Seller &amp; Manager IDs + Passwords</li>
            <li>✓ Live order fulfillment, stock &amp; review moderation</li>
          </ul>
        </div>
        <div class="admin-auth-right">
          <h2>${needsBootstrap ? 'Create Super Admin' : 'Admin Sign In'}</h2>
          <p class="sub">${needsBootstrap ? 'This one-time setup locks automatically after creation.' : 'Connected directly to SHOPNEX live database.'}</p>
          <form class="form-stack" id="admin-auth-form">
            ${needsBootstrap ? `<div class="field"><label for="adm-name">Admin Full Name</label><input id="adm-name" name="name" required placeholder="e.g. Rahul Sharma" /></div>` : ''}
            <div class="field"><label for="adm-email">Admin Email ID</label><input id="adm-email" name="email" type="email" required placeholder="admin@yourstore.in" /></div>
            <div class="field"><label for="adm-pass">Password (min 8 chars)</label><input id="adm-pass" name="password" type="password" minlength="8" required placeholder="Enter strong password" /></div>
            <div class="form-error" id="adm-auth-err"></div>
            <button class="btn btn-primary" type="submit" style="height:43px">${needsBootstrap ? 'Create Admin & Enter Dashboard →' : 'Sign In to Admin Panel →'}</button>
          </form>
          <div style="margin-top:18px;font-size:11.5px;color:var(--muted)">
            Looking for the customer storefront? <a href="/" style="color:var(--blue);font-weight:700">Open SHOPNEX Storefront ↗</a>
          </div>
        </div>
      </div>
    </div>
  `;

  const stage = $('#admin-auth-3d');
  if (stage) active3D = mount3DViewer(stage, { modelType: 'laptop', primaryColor: '#d9fb61', autoRotate: true, initialZoom: 4.1 });

  $('#admin-auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type="submit"]', e.currentTarget);
    btn.disabled = true;
    const body = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      const endpoint = needsBootstrap ? '/api/admin/bootstrap' : '/api/admin/login';
      const res = await api(endpoint, { method: 'POST', body: JSON.stringify(body) });
      if (active3D) { active3D.destroy(); active3D = null; }
      setAdminSession(res.token, res.user);
      showToast(`Welcome, ${res.user.name}!`);
      renderShell();
    } catch (err) {
      $('#adm-auth-err').textContent = err.message;
      btn.disabled = false;
    }
  });
}

let admNotifTimer = null;
let admLastNotifId = 0;

function playAdmChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(784, now);
    osc.frequency.setValueAtTime(1046.5, now + 0.11);
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.35);
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch {}
}

function updateAdmNotifBadge(unreadCount) {
  const b = $('#adm-notif-badge');
  if (!b) return;
  const cnt = Number(unreadCount || 0);
  b.hidden = cnt < 1;
  b.textContent = cnt > 99 ? '99+' : String(cnt);
}

async function pollAdmNotifs(silentInit = false) {
  if (!state.token || !state.user) return;
  try {
    const data = await api('/api/notifications');
    updateAdmNotifBadge(data.unreadCount);
    const newest = (data.notifications || [])[0];
    if (newest && newest.id > admLastNotifId) {
      if (!silentInit && admLastNotifId > 0 && !newest.is_read) {
        playAdmChime();
        showToast(`${newest.title} — ${newest.message}`);
        if (typeof Notification === 'function' && Notification.permission === 'granted') {
          try { new Notification(newest.title, { body: newest.message, icon: '/icon-192.png?v=20261219-logo2' }); } catch {}
        }
      }
      admLastNotifId = newest.id;
    }
  } catch {}
}

function startAdmNotifPolling() {
  if (admNotifTimer) { clearInterval(admNotifTimer); admNotifTimer = null; }
  admLastNotifId = 0;
  pollAdmNotifs(true);
  admNotifTimer = setInterval(() => pollAdmNotifs(false), 6000);
}

async function openAdmNotifModal() {
  openModal(`
    <div class="modal-head">
      <h2>🔔 Admin &amp; Store Notifications</h2>
      <button class="close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body" id="adm-notif-body">Loading notifications...</div>
  `, true);
  try {
    const data = await api('/api/notifications');
    updateAdmNotifBadge(data.unreadCount);
    const list = data.notifications || [];
    const body = $('#adm-notif-body');
    if (!body) return;
    const permGranted = typeof Notification === 'function' && Notification.permission === 'granted';
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px">
        <span style="font-size:12px;color:var(--muted)"><strong>${data.unreadCount}</strong> unread alerts</span>
        <div style="display:flex;gap:7px;flex-wrap:wrap">
          ${typeof Notification === 'function' && !permGranted ? '<button type="button" class="btn btn-primary btn-sm" id="adm-enable-push">🔔 Enable Browser Alerts</button>' : ''}
          ${list.length ? '<button type="button" class="btn btn-outline btn-sm" id="adm-read-all">✓ Mark All Read</button>' : ''}
        </div>
      </div>
      <div class="notif-list">
        ${list.length ? list.map(n => `
          <button type="button" class="notif-item ${n.is_read ? '' : 'unread'}" data-adm-nid="${n.id}" data-adm-ntab="${esc(n.link_tab || 'orders')}">
            <strong>${esc(n.title)}</strong>
            <p>${esc(n.message)}</p>
            <small>${formatDate(n.created_at)} · ${n.is_read ? 'Read' : 'New'}</small>
          </button>`).join('') : '<div style="text-align:center;color:var(--muted);padding:20px">No notifications yet! New orders, seller submissions &amp; returns appear here.</div>'}
      </div>
    `;
    $('#adm-enable-push', body)?.addEventListener('click', async () => {
      const res = await Notification.requestPermission();
      showToast(res === 'granted' ? '🔔 Browser alerts enabled!' : 'Permission denied in browser settings.');
      openAdmNotifModal();
    });
    $('#adm-read-all', body)?.addEventListener('click', async () => {
      await api('/api/notifications/read-all', { method: 'POST' });
      updateAdmNotifBadge(0);
      openAdmNotifModal();
    });
    $$('[data-adm-nid]', body).forEach(btn => btn.addEventListener('click', async () => {
      try { await api(`/api/notifications/${btn.dataset.admNid}/read`, { method: 'PATCH' }); } catch {}
      closeModal();
      pollAdmNotifs(true);
      const tab = btn.dataset.admNtab;
      if (['overview', 'products', 'users', 'orders', 'support', 'reviews', 'email'].includes(tab)) {
        state.tab = tab;
        $$('.sidebar-nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
        loadTab();
      }
    }));
  } catch (err) {
    const body = $('#adm-notif-body');
    if (body) body.innerHTML = `<div style="color:var(--red)">${esc(err.message)}</div>`;
  }
}

function renderShell() {
  const navItems = [
    ['overview', '📊', 'Overview & Analytics'],
    ['products', '📦', 'All Products & 3D'],
    ['users', '👥', 'Staff & User Accounts'],
    ['orders', '🚚', 'Orders & Fulfillment'],
    ['fleet', '🗺️', 'Live Hub & Fleet Map'],
    ['festivals', '🎉', 'Festivals & Offers'],
    ['support', '🎧', 'Customer Support'],
    ['reviews', '⭐', 'Reviews Moderation'],
    ['email', '📧', 'Gmail OTP & UPI Setup'],
  ];

  root.innerHTML = `
    <div class="admin-layout">
      <aside class="admin-sidebar">
        <div class="sidebar-brand">
          <div class="sidebar-logo"><img src="/favicon.svg?v=20261219-logo2" alt="SHOPNEX" /></div>
          <div>
            <strong>SHOPNEX</strong>
            <small>ADMIN PANEL</small>
          </div>
        </div>
        <nav class="sidebar-nav">
          ${navItems.map(([id, icon, label]) => `
            <button data-tab="${id}" class="${state.tab === id ? 'active' : ''}">
              <span>${icon}</span><span>${label}</span>
            </button>`).join('')}
        </nav>
        <div class="sidebar-footer">
          <div class="admin-user-pill">
            <div class="admin-avatar">${esc(state.user.name.slice(0, 1).toUpperCase())}</div>
            <div>
              <strong>${esc(state.user.name)}</strong>
              <small>${esc(state.user.email)}</small>
            </div>
          </div>
          <a class="btn btn-lime btn-sm" href="/" target="_blank" rel="noopener">View Live Storefront ↗</a>
          <button class="btn btn-outline btn-sm" id="admin-logout" style="background:rgba(255,255,255,0.08);color:#fff;border-color:rgba(255,255,255,0.18)">Sign Out</button>
        </div>
      </aside>

      <main class="admin-main">
        <header class="admin-topbar">
          <div>
            <h1 id="topbar-title">Overview &amp; Analytics</h1>
            <p id="topbar-sub">Real-time control over SHOPNEX products, staff accounts, and customer orders.</p>
          </div>
          <div class="topbar-actions">
            <button class="btn btn-outline btn-sm adm-notif-btn" id="adm-notif-btn" title="Live Orders &amp; Staff Alerts">
              🔔 Alerts <span class="adm-notif-badge" id="adm-notif-badge" hidden>0</span>
            </button>
            <button class="btn btn-primary btn-sm" id="quick-create-staff">＋ Create Seller / Manager</button>
            <button class="btn btn-lime btn-sm" id="quick-add-product">＋ Add 3D Product</button>
          </div>
        </header>
        <section class="admin-content" id="admin-content"></section>
      </main>
    </div>
  `;

  $$('.sidebar-nav button').forEach(btn => btn.addEventListener('click', () => {
    state.tab = btn.dataset.tab;
    $$('.sidebar-nav button').forEach(b => b.classList.toggle('active', b === btn));
    loadTab();
  }));
  $('#admin-logout').addEventListener('click', () => { if (admNotifTimer) { clearInterval(admNotifTimer); admNotifTimer = null; } logout(true); });
  $('#adm-notif-btn').addEventListener('click', openAdmNotifModal);
  $('#quick-create-staff').addEventListener('click', () => openCreateStaffModal());
  $('#quick-add-product').addEventListener('click', () => openProductModal());

  startAdmNotifPolling();
  loadTab();
}

async function loadTab() {
  const content = $('#admin-content');
  const titles = {
    overview: ['Overview & Analytics', 'Live store revenue, inventory health, and recent order activity.'],
    products: ['All Products & 3D Studio', 'Full visibility and control across every seller and platform product.'],
    users: ['Staff & User Accounts', 'Create Seller & Manager IDs/passwords, reset credentials, or manage access.'],
    orders: ['Orders & Fulfillment', 'Inspect every customer order and advance shipping statuses.'],
    fleet: ['Live Hub & Delivery Fleet Map', 'See all Admin Hubs and live GPS locations of every Delivery Partner on one interactive map.'],
    festivals: ['One-Click Festival UI & Offers', 'Switch entire storefront UI/UX theme & live festival discount in 1 click (New Year, Diwali, Holi, Eid, Christmas & more).'],
    support: ['Customer Support Desk', 'View all customer messages & complaints and reply directly as Admin (shared with Managers).'],
    reviews: ['Reviews Moderation', 'Monitor verified buyer reviews across all products.'],
    email: ['Gmail OTP Setup', 'Connect your Gmail App Password so customers receive real 6-digit OTPs in their Gmail inbox.'],
  };
  $('#topbar-title').textContent = titles[state.tab][0];
  $('#topbar-sub').textContent = titles[state.tab][1];
  content.innerHTML = '<div class="card"><div class="card-body">Loading live data...</div></div>';

  try {
    if (state.tab === 'overview') await renderOverview(content);
    else if (state.tab === 'products') await renderProductsTab(content);
    else if (state.tab === 'users') await renderUsersTab(content);
    else if (state.tab === 'orders') await renderOrdersTab(content);
    else if (state.tab === 'fleet') await renderFleetMapTab(content);
    else if (state.tab === 'festivals') await renderFestivalsTab(content);
    else if (state.tab === 'support') await renderSupportTab(content);
    else if (state.tab === 'reviews') await renderReviewsTab(content);
    else if (state.tab === 'email') await renderEmailSettingsTab(content);
  } catch (err) {
    content.innerHTML = `<div class="card"><div class="card-body" style="color:var(--red)">${esc(err.message)}</div></div>`;
  }
}

async function renderOverview(content) {
  const [d, refData] = await Promise.all([
    api('/api/admin/overview'),
    api('/api/referrals/me').catch(() => null),
  ]);
  const totalUsers = Object.values(d.usersByRole).reduce((a, b) => a + b, 0);
  const staffCount = (d.usersByRole.seller || 0) + (d.usersByRole.manager || 0) + (d.usersByRole.delivery || 0) + (d.usersByRole.admin || 0);
  const maxCatCount = Math.max(1, ...d.categories.map(c => c.products));

  const cs = d.cloudSync || {};
  const isLocalHost = ['localhost', '127.0.0.1'].includes(location.hostname) || /^192\.168\.|^10\.|^172\./.test(location.hostname);
  const dbBanner = cs.enabled
    ? `<div class="card" style="margin-bottom:14px;border-left:4px solid #15803d"><div class="card-body" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div>
          <strong style="font-size:13px;color:#15803d">✓ Cloud Database Auto-Sync Active (${esc(cs.repo)})</strong>
          <div style="font-size:11px;color:var(--muted)">Users, orders &amp; products automatically save &amp; restore across server restarts.${cs.lastSyncAt ? ` Last synced: ${formatDate(cs.lastSyncAt)}` : ''}${cs.lastSyncError ? ` · <span style="color:var(--red)">Warning: ${esc(cs.lastSyncError)}</span>` : ''}</div>
        </div>
        <button class="btn btn-outline btn-sm" id="ov-sync-now">☁ Backup Now</button>
      </div></div>`
    : (cs.hasPersistentDisk
      ? `<div class="card" style="margin-bottom:14px;border-left:4px solid #15803d"><div class="card-body"><strong style="font-size:13px;color:#15803d">✓ Persistent Disk Storage Active</strong><div style="font-size:11px;color:var(--muted)">SQLite database is mounted on persistent storage.</div></div></div>`
      : (!isLocalHost
        ? `<div class="card" style="margin-bottom:14px;border-left:4px solid #d97706"><div class="card-body">
            <strong style="font-size:13px;color:#b45309">⚠️ Temporary Storage Warning (Render Free Tier)</strong>
            <div style="font-size:11.5px;color:var(--muted);margin-top:3px">Server sleep ya redeploy par naye accounts aur orders reset ho sakte hain. Isko 100% permanent (FREE) karne ke liye Render Env Vars me <code>CLOUD_SYNC_GITHUB_REPO</code> (private repo) aur <code>CLOUD_SYNC_GITHUB_TOKEN</code> add karein (ya Persistent Disk lagayein).</div>
          </div></div>`
        : ''));

  const pendingBanner = d.products.pendingApproval > 0
    ? `<div class="card" style="margin-bottom:14px;border-left:4px solid #f59e0b;background:#fffbeb"><div class="card-body" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div>
          <strong style="font-size:13px;color:#b45309">⏳ ${d.products.pendingApproval} Seller Product(s) Waiting for Admin Review</strong>
          <div style="font-size:11px;color:#78350f">Seller ne naye products bheje hain — details check karein, zaroorat ho toh edit karein, aur Accept karke live list karein.</div>
        </div>
        <button class="btn btn-primary btn-sm" id="ov-review-pending">Review Pending Products →</button>
      </div></div>`
    : '';

  const refBanner = refData ? `
    <div class="card" style="margin-bottom:14px;border-left:4px solid #16a34a;background:#f0fdf4">
      <div class="card-body" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div>
          <strong style="font-size:13px;color:#14532d">🎁 Admin / Staff Refer &amp; Earn 20% OFF</strong>
          <div style="font-size:11.5px;color:#166534;margin-top:2px">Code: <code>${esc(refData.referralCode)}</code> · Link: <code>${esc(`${location.origin}/?ref=${refData.referralCode}`)}</code> · Unused Coupons: <strong>${(refData.availableCoupons || []).length}</strong></div>
        </div>
        <button class="btn btn-lime btn-sm" id="adm-copy-ref-btn">📋 Copy Referral Link</button>
      </div>
    </div>` : '';

  content.innerHTML = `
    ${dbBanner}
    ${pendingBanner}
    ${refBanner}
    <div class="kpi-grid">
      <div class="kpi-card">
        <small>TOTAL REVENUE (NON-CANCELLED)</small>
        <strong>${money(d.revenue)}</strong>
        <span>Live SQLite Total</span>
      </div>
      <div class="kpi-card">
        <small>TOTAL ORDERS</small>
        <strong>${d.totalOrders}</strong>
        <span>${d.ordersByStatus.CONFIRMED || 0} Pending · ${d.ordersByStatus.DELIVERED || 0} Delivered</span>
      </div>
      <div class="kpi-card ${(d.products.lowStock > 0 || d.products.pendingApproval > 0) ? 'warn' : ''}">
        <small>CATALOG PRODUCTS</small>
        <strong>${d.products.active} / ${d.products.total}</strong>
        <span>${d.products.pendingApproval ? `${d.products.pendingApproval} Pending Approval · ` : ''}${d.products.lowStock} Low Stock</span>
      </div>
      <div class="kpi-card">
        <small>ACCOUNTS &amp; STAFF</small>
        <strong>${totalUsers}</strong>
        <span>${staffCount} Staff · <a href="#" id="ov-go-support" style="color:var(--blue);font-weight:700;text-decoration:underline">${d.openTickets || 0} Open Support Tickets</a></span>
      </div>
    </div>

    <div class="split-grid">
      <div class="card">
        <div class="card-head"><h2>Inventory by Category</h2><button class="btn btn-outline btn-sm" id="ov-go-prod">Manage Products →</button></div>
        <div class="card-body">
          ${d.categories.map(c => `
            <div class="bar-row">
              <div class="bar-row-head"><span>${esc(c.category)}</span><span>${c.products} products · ${c.stock} units</span></div>
              <div class="bar-track"><div class="bar-fill" style="width:${Math.round((c.products / maxCatCount) * 100)}%"></div></div>
            </div>`).join('') || '<p>No categories yet.</p>'}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Low Stock Alerts</h2><span class="pill pill-amber">${d.lowStockList.length} items</span></div>
        <div class="card-body">
          ${d.lowStockList.length ? d.lowStockList.map(p => `
            <div style="display:flex;align-items:center;justify-content:space-between;padding:7px 0;border-bottom:1px solid #f1f4f9">
              <div class="prod-cell"><img src="${esc(p.image)}" alt="" /><div><strong style="font-size:12px">${esc(p.title)}</strong><div style="font-size:10.5px;color:var(--muted)">${esc(p.category)}</div></div></div>
              <span class="pill ${p.stock < 5 ? 'pill-red' : 'pill-amber'}">${p.stock} left</span>
            </div>`).join('') : '<p style="color:var(--muted)">All active products have healthy stock.</p>'}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Recent Orders</h2><button class="btn btn-outline btn-sm" id="ov-go-orders">View All Orders →</button></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Order ID</th><th>Customer</th><th>Date</th><th>Payment</th><th>Total</th><th>Status</th></tr></thead>
          <tbody>
            ${d.recentOrders.length ? d.recentOrders.map(o => `
              <tr>
                <td><strong>#${o.id}</strong></td>
                <td>${esc(o.customer_name)}</td>
                <td>${formatDate(o.created_at)}</td>
                <td><span class="pill pill-dark">${esc(o.payment_method)}</span></td>
                <td><strong>${money(o.total)}</strong></td>
                <td><span class="pill pill-blue">${esc(o.status)}</span></td>
              </tr>`).join('') : '<tr><td colspan="6" style="text-align:center;color:var(--muted)">No orders placed yet.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  $('#ov-go-prod')?.addEventListener('click', () => { state.productApprovalFilter = ''; state.tab = 'products'; renderShell(); });
  $('#adm-copy-ref-btn')?.addEventListener('click', async () => {
    const shareUrl = `${location.origin}/?ref=${encodeURIComponent(refData?.referralCode || '')}`;
    try { await navigator.clipboard.writeText(shareUrl); } catch {}
    showToast('🎁 Admin/Staff Referral Link copied!');
  });
  $('#ov-review-pending')?.addEventListener('click', () => { state.productApprovalFilter = 'PENDING'; state.tab = 'products'; renderShell(); });
  $('#ov-go-orders')?.addEventListener('click', () => { state.tab = 'orders'; renderShell(); });
  $('#ov-go-support')?.addEventListener('click', (e) => { e.preventDefault(); state.tab = 'support'; renderShell(); });
  $('#ov-sync-now')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Syncing...';
    try {
      await api('/api/admin/cloud-sync', { method: 'POST' });
      showToast('Database backed up to Cloud!');
      renderOverview(content);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '☁ Backup Now';
      showToast(err.message);
    }
  });
}

async function renderProductsTab(content) {
  const data = await api('/api/admin/products');
  const sellers = data.sellers || [];
  const categories = [...new Set(data.products.map(p => p.category))];
  const pendingCount = data.products.filter(p => p.approval_status === 'PENDING').length;

  content.innerHTML = `
    ${pendingCount > 0 ? `
      <div class="card" style="margin-bottom:14px;border-left:4px solid #f59e0b;background:#fffbeb">
        <div class="card-body" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div>
            <strong style="font-size:13px;color:#b45309">⏳ ${pendingCount} Seller Submission(s) Pending Admin Approval</strong>
            <div style="font-size:11px;color:#78350f">Ye products abhi live storefront par nahi dikh rahe. Sahi lage toh <strong>Accept &amp; List</strong> dabayein, ya <strong>Fix &amp; Review</strong> se edit karke list karein.</div>
          </div>
          <button class="btn btn-primary btn-sm" id="adm-filter-pending-btn">${state.productApprovalFilter === 'PENDING' ? 'Show All Products' : `Show Pending (${pendingCount})`}</button>
        </div>
      </div>` : ''}
    <div class="card">
      <div class="card-body">
        <div class="toolbar">
          <div class="toolbar-left">
            <input class="input-search" id="adm-prod-search" placeholder="Search title, brand, seller..." value="${esc(state.productSearch)}" />
            <select class="select-input" id="adm-prod-cat">
              <option value="">All Categories</option>
              ${categories.map(c => `<option value="${esc(c)}" ${state.productCategory === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
            </select>
            <select class="select-input" id="adm-prod-approval">
              <option value="">All Approvals</option>
              <option value="PENDING" ${state.productApprovalFilter === 'PENDING' ? 'selected' : ''}>⏳ Pending (${pendingCount})</option>
              <option value="APPROVED" ${state.productApprovalFilter === 'APPROVED' ? 'selected' : ''}>✓ Approved / Live</option>
              <option value="REJECTED" ${state.productApprovalFilter === 'REJECTED' ? 'selected' : ''}>✕ Rejected</option>
            </select>
          </div>
          <button class="btn btn-primary" id="adm-add-prod-btn">＋ Add New 3D Product</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Product</th><th>Owner / Seller</th><th>3D Model</th><th>Price / MRP</th><th>Stock</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="adm-prod-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  function paintRows() {
    const filtered = data.products.filter(p => {
      const q = state.productSearch.trim().toLowerCase();
      if (q && !`${p.title} ${p.brand} ${p.category} ${p.seller_name || ''}`.toLowerCase().includes(q)) return false;
      if (state.productCategory && p.category !== state.productCategory) return false;
      if (state.productApprovalFilter && (p.approval_status || 'APPROVED') !== state.productApprovalFilter) return false;
      return true;
    });
    const tbody = $('#adm-prod-tbody', content);
    tbody.innerHTML = filtered.length ? filtered.map(p => {
      const st = p.approval_status || 'APPROVED';
      const isPending = st === 'PENDING';
      const isRejected = st === 'REJECTED';
      const statusHtml = isPending
        ? '<span class="pill pill-amber">⏳ PENDING REVIEW</span>'
        : isRejected
          ? `<span class="pill pill-red">✕ REJECTED</span>${p.review_note ? `<div style="font-size:10px;color:var(--red);margin-top:3px;max-width:140px">${esc(p.review_note)}</div>` : ''}`
          : `<span class="pill ${p.is_active ? 'pill-green' : 'pill-red'}">${p.is_active ? 'ACTIVE' : 'HIDDEN'}</span>`;
      const actionsHtml = (isPending || isRejected)
        ? `
            <button class="btn btn-primary btn-sm" data-approve-prod="${p.id}">✓ Accept &amp; List</button>
            <button class="btn btn-outline btn-sm" data-edit-prod="${p.id}">✏️ Fix &amp; Review</button>
            ${isPending ? `<button class="btn btn-outline btn-sm" style="color:var(--red);border-color:#fca5a5" data-reject-prod="${p.id}">✕ Reject</button>` : ''}
            <button class="btn btn-danger btn-sm" data-del-prod="${p.id}">Delete</button>
          `
        : `
            <button class="btn btn-outline btn-sm" data-edit-prod="${p.id}">Edit</button>
            <button class="btn btn-outline btn-sm" data-vis-prod="${p.id}" data-next="${!p.is_active}">${p.is_active ? 'Hide' : 'Publish'}</button>
            <button class="btn btn-danger btn-sm" data-del-prod="${p.id}">Delete</button>
          `;
      return `
      <tr>
        <td>
          <div class="prod-cell">
            <img src="${esc(p.image)}" alt="" />
            <div>
              <strong>${esc(p.title)}</strong>
              <div style="font-size:10.5px;color:var(--muted)">${esc(p.brand)} · ${esc(p.category)}${(p.images?.length || 1) > 1 ? ` · <span style="color:#0f766e;font-weight:700">📷 ${p.images.length} photos</span>` : ''}${p.is_instant ? ` · <span style="color:#047857;font-weight:800">⚡ ${Number(p.instant_mins || 15)}m</span>` : ''}${p.requires_rx ? ' · <span style="color:#be123c;font-weight:800">℞ Rx</span>' : ''}${p.flipkart_url ? ' · <span style="color:var(--blue)">Flipkart Linked ↗</span>' : ''}</div>
            </div>
          </div>
        </td>
        <td>${p.seller_name ? `<strong>${esc(p.seller_name)}</strong><div style="font-size:10px;color:var(--muted)">${esc(p.seller_email)}</div>` : '<span class="pill pill-dark">Platform Owned</span>'}</td>
        <td><span class="pill pill-blue">◈ ${esc(p.model3d)}</span></td>
        <td><strong>${money(p.price)}</strong> <del style="color:var(--muted);font-size:10.5px">${money(p.mrp)}</del>${p.delivery_charge === null || p.delivery_charge === undefined ? '<div style="font-size:10px;color:var(--muted)">🚚 Store Default</div>' : (Number(p.delivery_charge) === 0 ? '<div style="font-size:10px;color:#15803d;font-weight:700">✓ Free Delivery</div>' : `<div style="font-size:10px;color:var(--blue);font-weight:700">🚚 Delivery: ${money(p.delivery_charge)}</div>`)}</td>
        <td>
          <div class="stock-ctrl">
            <button data-stock-delta="-1" data-pid="${p.id}" data-cur="${p.stock}">−</button>
            <strong style="min-width:26px;text-align:center">${p.stock}</strong>
            <button data-stock-delta="5" data-pid="${p.id}" data-cur="${p.stock}">+5</button>
          </div>
        </td>
        <td>${statusHtml}</td>
        <td><div style="display:flex;gap:5px;flex-wrap:wrap">${actionsHtml}</div></td>
      </tr>`;
    }).join('') : '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:24px">No products match your filter.</td></tr>';

    $$('[data-stock-delta]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const next = Math.max(0, Number(btn.dataset.cur) + Number(btn.dataset.stockDelta));
      await api(`/api/admin/products/${btn.dataset.pid}/stock`, { method: 'PATCH', body: JSON.stringify({ stock: next }) });
      showToast(`Stock updated to ${next}`);
      renderProductsTab(content);
    }));
    $$('[data-approve-prod]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      await api(`/api/admin/products/${btn.dataset.approveProd}/approval`, { method: 'PATCH', body: JSON.stringify({ status: 'APPROVED' }) });
      showToast('✓ Product approved and listed live on storefront!');
      renderProductsTab(content);
    }));
    $$('[data-reject-prod]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const note = window.prompt('Rejection / correction note for Seller (optional):', 'Please verify price, image or product details.');
      if (note === null) return;
      await api(`/api/admin/products/${btn.dataset.rejectProd}/approval`, { method: 'PATCH', body: JSON.stringify({ status: 'REJECTED', note }) });
      showToast('Product marked rejected with feedback for Seller.');
      renderProductsTab(content);
    }));
    $$('[data-edit-prod]', tbody).forEach(btn => btn.addEventListener('click', () => {
      const prod = data.products.find(x => x.id === Number(btn.dataset.editProd));
      openProductModal(prod, sellers);
    }));
    $$('[data-vis-prod]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const active = btn.dataset.next === 'true';
      await api(`/api/products/${btn.dataset.visProd}/visibility`, { method: 'PATCH', body: JSON.stringify({ active }) });
      showToast(active ? 'Product published to live store.' : 'Product hidden from store.');
      renderProductsTab(content);
    }));
    $$('[data-del-prod]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const res = await api(`/api/admin/products/${btn.dataset.delProd}`, { method: 'DELETE' });
      showToast(res.archived ? res.message : 'Product deleted.');
      renderProductsTab(content);
    }));
  }

  paintRows();
  $('#adm-prod-search').addEventListener('input', (e) => { state.productSearch = e.target.value; paintRows(); });
  $('#adm-prod-cat').addEventListener('change', (e) => { state.productCategory = e.target.value; paintRows(); });
  $('#adm-prod-approval').addEventListener('change', (e) => { state.productApprovalFilter = e.target.value; paintRows(); });
  $('#adm-filter-pending-btn')?.addEventListener('click', () => {
    state.productApprovalFilter = state.productApprovalFilter === 'PENDING' ? '' : 'PENDING';
    renderProductsTab(content);
  });
  $('#adm-add-prod-btn').addEventListener('click', () => openProductModal(null, sellers));
}

function compressProductPhotoFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected photo.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file.'));
      img.onload = () => {
        const maxDim = 900;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function renderModel3dOptions(selected = 'headphones') {
  return MODEL_3D_GROUPS.map(g => `<optgroup label="${esc(g.label)}">${g.items.map(item => `<option value="${esc(item.id)}" ${selected === item.id ? 'selected' : ''}>${esc(item.label)}</option>`).join('')}</optgroup>`).join('');
}

async function openProductModal(product = null, sellersList = null) {
  let sellers = sellersList;
  if (!sellers) {
    try { sellers = (await api('/api/admin/products')).sellers || []; } catch { sellers = []; }
  }
  const editing = Boolean(product);
  const needsReview = editing && (product.approval_status === 'PENDING' || product.approval_status === 'REJECTED');
  const existingImgs = Array.isArray(product?.images) && product.images.length ? product.images : (product?.image ? [product.image] : ['https://images.unsplash.com/photo-1546435770-a3e426bf472b?auto=format&fit=crop&w=900&q=85']);
  const slotVals = [0, 1, 2, 3, 4].map(i => existingImgs[i] || '');

  openModal(`
    <div class="modal-head">
      <h2>${needsReview ? 'Review Seller Product & Publish' : editing ? 'Edit Product & 3D Model' : 'Create New 3D Product'}</h2>
      <button class="close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      ${needsReview ? `<div style="margin-bottom:12px;padding:10px 12px;border-radius:9px;background:#fffbeb;border:1px solid #fcd34d;font-size:12px;color:#92400e"><strong>⏳ Seller Submission Review:</strong> Details check karein — agar kuch galat ho toh yahan thik karke neeche <strong>Save Fix &amp; List Live</strong> dabayein.</div>` : ''}
      <div class="adm-prod-modal-grid">
        <form class="form-stack" id="adm-prod-form">
          <div class="form-grid">
            <div class="field"><label>Product Title</label><input name="title" required value="${esc(product?.title || '')}" placeholder="e.g. Sony WH-1000XM5" /></div>
            <div class="field"><label>Brand</label><input name="brand" value="${esc(product?.brand || 'SHOPNEX')}" /></div>
          </div>
          <div class="field"><label>Description</label><textarea name="description" required>${esc(product?.description || '')}</textarea></div>
          <div class="form-grid">
            <div class="field"><label>Category</label><select name="category">${['Mobiles & Tech','Electronics','Fashion','Beauty','Home & Living','Books & Media','Sports','Medical & Pharmacy'].map(c => `<option ${product?.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
            <div class="field"><label>3D Model Geometry (Shown After Photos)</label><select name="model3d" id="adm-m3d-select">${renderModel3dOptions(product?.model3d || 'headphones')}</select></div>
          </div>
          <div class="form-grid" style="background:#ecfdf5;padding:9px 11px;border-radius:9px;border:1px solid #a7f3d0">
            <label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;color:#065f46;cursor:pointer"><input type="checkbox" name="isInstant" ${product?.is_instant ? 'checked' : ''} /> ⚡ 15-Min Instant Delivery</label>
            <label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;color:#be123c;cursor:pointer"><input type="checkbox" name="requiresRx" ${product?.requires_rx ? 'checked' : ''} /> ℞ Requires Rx Prescription</label>
          </div>
          <div class="field"><label>Instant Delivery ETA (Minutes)</label><input name="instantMins" type="number" min="5" max="60" value="${Number(product?.instant_mins || 15)}" /></div>
          <div class="form-grid">
            <div class="field"><label>Selling Price (₹)</label><input name="price" type="number" min="0" required value="${product?.price ?? ''}" /></div>
            <div class="field"><label>MRP (₹)</label><input name="mrp" type="number" min="0" required value="${product?.mrp ?? ''}" /></div>
          </div>
          <div class="form-grid">
            <div class="field"><label>Stock Quantity</label><input name="stock" type="number" min="0" required value="${product?.stock ?? 20}" /></div>
            <div class="field"><label>Delivery Charge (₹, Blank = Store Default, 0 = Free)</label><input name="deliveryCharge" type="number" min="0" value="${product?.delivery_charge ?? ''}" placeholder="Store Default" /></div>
          </div>
          <div class="form-grid">
            <div class="field"><label>Assign Seller Account</label>
              <select name="sellerId">
                <option value="0">Platform Owned (SHOPNEX)</option>
                ${sellers.map(s => `<option value="${s.id}" ${product?.seller_id === s.id ? 'selected' : ''}>${esc(s.name)} (${esc(s.email)})</option>`).join('')}
              </select>
            </div>
            <div class="field"><label>Badge (Optional)</label><input name="badge" value="${esc(product?.badge || '')}" placeholder="BESTSELLER, NEW..." /></div>
          </div>
          <div class="field"><label>Size / Storage Variants (Comma-separated, e.g. S, M, L, XL or 128GB, 256GB)</label><input name="variants" value="${esc(Array.isArray(product?.variants) ? product.variants.join(', ') : '')}" placeholder="Optional: S, M, L, XL" /></div>
          <div class="field">
            <label>Real Product Photos (1 Required + Up to 4 More — URL or Upload)</label>
            <div class="img-slots-wrap">
              ${slotVals.map((val, idx) => `
                <div class="img-slot-row">
                  <img class="img-slot-thumb" data-adm-slot-prev="${idx}" src="${esc(val || '/favicon.svg?v=20261219-logo2')}" alt="" />
                  <input name="imgSlot${idx}" data-adm-slot-inp="${idx}" ${idx === 0 ? 'required' : ''} value="${esc(val)}" placeholder="${idx === 0 ? 'Photo 1 (Main Real Photo URL or Upload)...' : `Photo ${idx + 1} (Optional URL or Upload)...`}" />
                  <input type="file" accept="image/*" hidden data-adm-slot-file="${idx}" />
                  <button type="button" class="img-slot-upload" data-adm-slot-pick="${idx}">📷 Upload</button>
                </div>`).join('')}
            </div>
          </div>
          <div class="field"><label>Flipkart Affiliate / Product URL (Optional — enables "Buy on Flipkart ↗")</label><input name="flipkartUrl" type="url" value="${esc(product?.flipkart_url || '')}" placeholder="https://www.flipkart.com/..." /></div>
          <div class="form-error" id="adm-prod-err"></div>
          <button class="btn btn-primary" type="submit" style="height:42px">${needsReview ? '✓ Save Fix & List Live →' : editing ? 'Save Product Changes' : 'Publish Product to Storefront →'}</button>
        </form>

        <div>
          <small style="display:block;font-size:10px;font-weight:800;color:var(--muted);margin-bottom:6px">LIVE 3D MODEL PREVIEW</small>
          <div class="admin-3d-preview" id="adm-3d-stage"></div>
          <p style="font-size:11px;color:var(--muted);line-height:1.5;margin-top:8px">Drag to rotate the 3D geometry. Changing the 3D Model Geometry updates this preview instantly.</p>
        </div>
      </div>
    </div>
  `, true);

  const stage = $('#adm-3d-stage');
  const mountPreview = (model) => {
    if (active3D) active3D.destroy();
    active3D = mount3DViewer(stage, { modelType: model, primaryColor: '#2874f0', autoRotate: true, initialZoom: 4.0 });
  };
  mountPreview($('#adm-m3d-select').value);
  $('#adm-m3d-select').addEventListener('change', (e) => mountPreview(e.target.value));

  $$('[data-adm-slot-inp]').forEach(inp => inp.addEventListener('input', () => {
    const idx = inp.dataset.admSlotInp;
    const prev = $(`[data-adm-slot-prev="${idx}"]`);
    if (prev) prev.src = inp.value.trim() || '/favicon.svg?v=20261219-logo2';
  }));
  $$('[data-adm-slot-pick]').forEach(btn => btn.addEventListener('click', () => $(`[data-adm-slot-file="${btn.dataset.admSlotPick}"]`)?.click()));
  $$('[data-adm-slot-file]').forEach(fileInp => fileInp.addEventListener('change', async () => {
    const file = fileInp.files?.[0];
    if (!file) return;
    const idx = fileInp.dataset.admSlotFile;
    try {
      const dataUrl = await compressProductPhotoFile(file);
      const inp = $(`[data-adm-slot-inp="${idx}"]`);
      const prev = $(`[data-adm-slot-prev="${idx}"]`);
      if (inp) inp.value = dataUrl;
      if (prev) prev.src = dataUrl;
    } catch (err) { $('#adm-prod-err').textContent = err.message; }
  }));

  $('#adm-prod-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.currentTarget).entries());
    const images = [0, 1, 2, 3, 4].map(i => (fd[`imgSlot${i}`] || '').trim()).filter(Boolean);
    const body = { ...fd, images, image: images[0] || '' };
    body.price = Number(body.price);
    body.mrp = Number(body.mrp);
    body.stock = Number(body.stock);
    body.deliveryCharge = body.deliveryCharge === '' ? null : Number(body.deliveryCharge);
    body.sellerId = Number(body.sellerId) || null;
    body.isInstant = Boolean(fd.isInstant);
    body.requiresRx = Boolean(fd.requiresRx);
    body.instantMins = Number(fd.instantMins || 15);
    body.variants = String(fd.variants || '').split(',').map(v => v.trim()).filter(Boolean);
    if (needsReview) body.approve = true;
    try {
      await api(editing ? `/api/products/${product.id}` : '/api/products', { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
      closeModal();
      showToast(needsReview ? '✓ Product fixed, approved & listed live!' : editing ? 'Product updated!' : 'Product published!');
      if (state.tab === 'products') loadTab();
      else { state.tab = 'products'; renderShell(); }
    } catch (err) {
      $('#adm-prod-err').textContent = err.message;
    }
  });
}

async function renderUsersTab(content) {
  const data = await api('/api/admin/users');

  content.innerHTML = `
    ${state.lastIssuedCreds ? `
      <div class="creds-banner">
        <div>
          <strong style="color:#15803d;font-size:13px">✓ Staff Credentials Created — Ready to Share</strong>
          <div class="creds-code">
            <span>Role: <strong>${esc(state.lastIssuedCreds.role.toUpperCase())}</strong></span>
            <span>Login ID (Email): <strong>${esc(state.lastIssuedCreds.email)}</strong></span>
            <span>Password: <strong>${esc(state.lastIssuedCreds.password)}</strong></span>
          </div>
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn btn-primary btn-sm" id="copy-issued-creds">📋 Copy Credentials</button>
          <button class="btn btn-outline btn-sm" id="dismiss-creds">Dismiss</button>
        </div>
      </div>` : ''}

    <div class="card">
      <div class="card-body">
        <div class="toolbar">
          <div class="toolbar-left">
            <input class="input-search" id="adm-user-search" placeholder="Search name or email..." value="${esc(state.userSearch)}" />
            <select class="select-input" id="adm-role-filter">
              <option value="all" ${state.userRoleFilter === 'all' ? 'selected' : ''}>All Roles (${data.users.length})</option>
              <option value="seller" ${state.userRoleFilter === 'seller' ? 'selected' : ''}>Sellers</option>
              <option value="manager" ${state.userRoleFilter === 'manager' ? 'selected' : ''}>Managers</option>
              <option value="delivery" ${state.userRoleFilter === 'delivery' ? 'selected' : ''}>Delivery Partners</option>
              <option value="admin" ${state.userRoleFilter === 'admin' ? 'selected' : ''}>Admins</option>
              <option value="customer" ${state.userRoleFilter === 'customer' ? 'selected' : ''}>Customers</option>
            </select>
          </div>
          <button class="btn btn-orange" id="adm-create-staff-btn">＋ Create Seller / Manager / Delivery</button>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Name &amp; Phone</th><th>Email ID</th><th>Role</th><th>Wallet</th><th>Status</th><th>Joined</th><th>Admin Actions</th></tr></thead>
            <tbody id="adm-users-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  function paintUsers() {
    const filtered = data.users.filter(u => {
      if (state.userRoleFilter !== 'all' && u.role !== state.userRoleFilter) return false;
      const q = state.userSearch.trim().toLowerCase();
      if (q && !`${u.name} ${u.email} ${u.role}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const tbody = $('#adm-users-tbody', content);
    tbody.innerHTML = filtered.length ? filtered.map(u => {
      const isSelf = u.id === state.user.id;
      const rolePill = u.role === 'admin' ? 'pill-dark' : u.role === 'manager' ? 'pill-amber' : u.role === 'seller' ? 'pill-blue' : 'pill-green';
      return `<tr>
        <td><strong>${esc(u.name)}</strong>${u.phone ? `<div style="font-size:10.5px;color:var(--muted)">📞 ${esc(u.phone)}</div>` : ''}</td>
        <td><code>${esc(u.email)}</code></td>
        <td>
          ${isSelf ? `<span class="pill ${rolePill}">ADMIN (YOU)</span>` : `
            <select class="select-input" style="height:30px;font-size:11px" data-change-role="${u.id}">
              ${['customer', 'seller', 'manager', 'delivery', 'admin'].map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r.toUpperCase()}</option>`).join('')}
            </select>
            ${u.role === 'seller' ? `
              <select class="select-input" style="height:26px;font-size:10px;margin-top:4px;border-color:${u.allowed_category ? '#93c5fd' : 'var(--line)'};background:${u.allowed_category ? '#eff6ff' : '#fff'};color:${u.allowed_category ? '#1d4ed8' : 'var(--ink)'}" data-seller-scope="${u.id}" title="Seller Category Access">
                <option value="" ${!u.allowed_category ? 'selected' : ''}>All Categories</option>
                <option value="Medical & Pharmacy" ${u.allowed_category === 'Medical & Pharmacy' ? 'selected' : ''}>💊 Medical Only</option>
              </select>` : ''}`}
        </td>
        <td>
          <div style="display:flex;align-items:center;gap:6px">
            <strong style="color:${Number(u.wallet_balance || 0) > 0 ? '#15803d' : 'var(--ink)'}">💳 ${money(u.wallet_balance || 0)}</strong>
            <button class="btn btn-outline btn-sm" style="padding:2px 7px;font-size:10px" data-wallet-adj="${u.id}" data-uname="${esc(u.name)}" data-wbal="${Number(u.wallet_balance || 0)}">+/-</button>
          </div>
        </td>
        <td><span class="pill ${u.is_active ? 'pill-green' : 'pill-red'}">${u.is_active ? 'ACTIVE' : 'SUSPENDED'}</span></td>
        <td>${formatDate(u.created_at)}</td>
        <td>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-outline btn-sm" data-reset-pw="${u.id}" data-uname="${esc(u.name)}" data-uemail="${esc(u.email)}">Reset Password</button>
            ${!isSelf ? `<button class="btn btn-outline btn-sm" data-toggle-user="${u.id}" data-next="${!u.is_active}">${u.is_active ? 'Suspend' : 'Activate'}</button>
            <button class="btn btn-danger btn-sm" data-del-user="${u.id}">Delete</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('') : '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:24px">No accounts match this filter.</td></tr>';

    $$('[data-wallet-adj]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const uid = Number(btn.dataset.walletAdj);
      const raw = window.prompt(`Credit Wallet for ${btn.dataset.uname} (Current: ₹${btn.dataset.wbal}).\nEnter amount in ₹ (prefix - to debit):`, '100');
      if (raw === null) return;
      const num = Number(raw.trim());
      if (!Number.isFinite(num) || num === 0) return showToast('Enter a valid non-zero amount.');
      const reason = window.prompt('Reason / Note for Passbook:', num > 0 ? 'Wallet credit by Admin' : 'Wallet adjustment by Admin');
      if (reason === null) return;
      try {
        const res = await api(`/api/admin/users/${uid}/wallet`, {
          method: 'POST',
          body: JSON.stringify({ type: num > 0 ? 'CREDIT' : 'DEBIT', amount: Math.abs(num), reason }),
        });
        showToast(`✓ Wallet updated! New balance: ${money(res.walletBalance)}`);
        renderUsersTab(content);
      } catch (err) { showToast(err.message); }
    }));

    $$('[data-change-role]', tbody).forEach(sel => sel.addEventListener('change', async () => {
      try {
        await api(`/api/users/${sel.dataset.changeRole}/role`, { method: 'PATCH', body: JSON.stringify({ role: sel.value }) });
        showToast('Account role updated.');
        renderUsersTab(content);
      } catch (err) { showToast(err.message); renderUsersTab(content); }
    }));
    $$('[data-seller-scope]', tbody).forEach(sel => sel.addEventListener('change', async () => {
      try {
        await api(`/api/admin/users/${sel.dataset.sellerScope}/seller-scope`, { method: 'PATCH', body: JSON.stringify({ allowedCategory: sel.value }) });
        showToast(sel.value ? `Seller restricted to ${sel.value} only.` : 'Seller can now add all categories.');
        renderUsersTab(content);
      } catch (err) { showToast(err.message); renderUsersTab(content); }
    }));
    $$('[data-reset-pw]', tbody).forEach(btn => btn.addEventListener('click', () => openResetPasswordModal(Number(btn.dataset.resetPw), btn.dataset.uname, btn.dataset.uemail)));
    $$('[data-toggle-user]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const active = btn.dataset.next === 'true';
      await api(`/api/admin/users/${btn.dataset.toggleUser}/status`, { method: 'PATCH', body: JSON.stringify({ active }) });
      showToast(active ? 'Account activated.' : 'Account suspended & signed out.');
      renderUsersTab(content);
    }));
    $$('[data-del-user]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/users/${btn.dataset.delUser}`, { method: 'DELETE' });
        showToast('Account deleted.');
        renderUsersTab(content);
      } catch (err) { showToast(err.message); }
    }));
  }

  paintUsers();
  $('#copy-issued-creds')?.addEventListener('click', () => {
    const c = state.lastIssuedCreds;
    const text = `SHOPNEX ${c.role.toUpperCase()} Login\nURL: ${location.origin}${c.role === 'admin' ? '/admin' : '/'}\nEmail ID: ${c.email}\nPassword: ${c.password}`;
    navigator.clipboard?.writeText(text).then(() => showToast('Credentials copied to clipboard!')).catch(() => showToast('Copy manually from the box above.'));
  });
  $('#dismiss-creds')?.addEventListener('click', () => { state.lastIssuedCreds = null; renderUsersTab(content); });
  $('#adm-user-search').addEventListener('input', (e) => { state.userSearch = e.target.value; paintUsers(); });
  $('#adm-role-filter').addEventListener('change', (e) => { state.userRoleFilter = e.target.value; paintUsers(); });
  $('#adm-create-staff-btn').addEventListener('click', () => openCreateStaffModal());
}

function openCreateStaffModal() {
  openModal(`
    <div class="modal-head">
      <h2>Create Staff / User Account</h2>
      <button class="close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      <p style="font-size:12px;color:var(--muted);margin-top:0">Create a Seller, Manager, Admin, or Customer account and assign their Login ID &amp; Password directly.</p>
      <form class="form-stack" id="create-staff-form">
        <div class="form-grid">
          <div class="field"><label>Account Role</label>
            <select name="role" id="staff-role-select" required>
              <option value="seller">🏪 Seller (Manage own products &amp; orders)</option>
              <option value="manager">📦 Manager (Manage all products &amp; fulfillment)</option>
              <option value="delivery">🚚 Delivery Partner (Pick up &amp; deliver orders)</option>
              <option value="admin">🛡️ Administrator (Full system access)</option>
              <option value="customer">🛍️ Customer</option>
            </select>
          </div>
          <div class="field"><label>Full Name</label><input name="name" required placeholder="e.g. Vikram Patel" /></div>
        </div>
        <div class="field" id="staff-seller-scope-wrap" style="background:#eff6ff;padding:10px 12px;border-radius:9px;border:1px solid #bfdbfe">
          <label style="color:#1e3a8a">Seller Category Access</label>
          <select name="allowedCategory">
            <option value="">🏪 All Categories (General Seller)</option>
            <option value="Medical & Pharmacy">💊 Medical &amp; Pharmacy Only (Medical Seller)</option>
          </select>
        </div>
        <div class="form-grid">
          <div class="field"><label>Login Email ID</label><input name="email" type="email" required placeholder="seller1@yourstore.in" /></div>
          <div class="field"><label>Phone Number (Optional)</label><input name="phone" placeholder="+91 9876543210" /></div>
        </div>
        <div class="field">
          <label>Assign Password (min 8 chars)</label>
          <div style="display:flex;gap:8px">
            <input id="staff-pw-input" name="password" type="text" minlength="8" required style="flex:1" placeholder="Enter or generate password" />
            <button type="button" class="btn btn-outline" id="gen-staff-pw">⚡ Generate</button>
          </div>
        </div>
        <div class="form-error" id="staff-create-err"></div>
        <button class="btn btn-orange" type="submit" style="height:42px">Create Account &amp; Issue Credentials →</button>
      </form>
    </div>
  `);

  $('#gen-staff-pw').addEventListener('click', () => { $('#staff-pw-input').value = generatePassword(10); });
  $('#staff-role-select').addEventListener('change', (e) => {
    $('#staff-seller-scope-wrap').style.display = e.target.value === 'seller' ? '' : 'none';
  });

  $('#create-staff-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api('/api/admin/users', { method: 'POST', body: JSON.stringify(form) });
      state.lastIssuedCreds = { role: form.role, email: form.email, password: form.password };
      closeModal();
      showToast(`${form.role.toUpperCase()} account created!`);
      state.tab = 'users';
      renderShell();
    } catch (err) {
      $('#staff-create-err').textContent = err.message;
    }
  });
}

function openResetPasswordModal(userId, name, email) {
  openModal(`
    <div class="modal-head">
      <h2>Reset Password — ${esc(name)}</h2>
      <button class="close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      <p style="font-size:12px;color:var(--muted);margin-top:0">Set a new password for <strong>${esc(email)}</strong>. Existing sessions for this account will be signed out.</p>
      <form class="form-stack" id="reset-pw-form">
        <div class="field">
          <label>New Password (min 8 characters)</label>
          <div style="display:flex;gap:8px">
            <input id="reset-pw-input" name="password" type="text" minlength="8" required style="flex:1" />
            <button type="button" class="btn btn-outline" id="gen-reset-pw">⚡ Generate</button>
          </div>
        </div>
        <div class="form-error" id="reset-pw-err"></div>
        <button class="btn btn-primary" type="submit" style="height:40px">Save New Password →</button>
      </form>
    </div>
  `);
  $('#gen-reset-pw').addEventListener('click', () => { $('#reset-pw-input').value = generatePassword(10); });
  $('#reset-pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = $('#reset-pw-input').value;
    try {
      await api(`/api/admin/users/${userId}/password`, { method: 'PATCH', body: JSON.stringify({ password }) });
      state.lastIssuedCreds = { role: 'staff/user', email, password };
      closeModal();
      showToast('Password updated successfully.');
      loadTab();
    } catch (err) {
      $('#reset-pw-err').textContent = err.message;
    }
  });
}

async function renderFleetMapTab(content) {
  let fleetTimer = null;
  let fleetCtrl = null;
  let selectedOrderId = null;
  const loadFleet = async () => api('/api/admin/fleet-map');
  let latestData = await loadFleet();

  content.innerHTML = `
    <div class="card" style="margin-bottom:14px">
      <div class="card-body">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <span class="pill pill-blue" id="flt-hubs-cnt">🏢 ${latestData.hubs.length} Hubs</span>
            <span class="pill pill-green" id="flt-riders-cnt">🛵 ${latestData.riders.length} Delivery Partners</span>
            <span class="pill pill-amber" id="flt-ords-cnt">📦 ${latestData.activeOrders.length} Active Orders</span>
            <span class="pill pill-dark" style="font-size:10px">● Auto-syncing every 8s</span>
          </div>
          <div style="display:flex;gap:7px;flex-wrap:wrap">
            <button type="button" class="btn btn-outline btn-sm" id="flt-fit-all">⌖ Fit All Hubs &amp; Riders</button>
            <button type="button" class="btn btn-primary btn-sm" id="flt-refresh-now">↻ Refresh Now</button>
          </div>
        </div>
        <div id="adm-fleet-map-host"></div>
        <div id="flt-order-inspector" style="margin-top:10px" hidden></div>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:14px">
      <div class="card">
        <div class="card-body">
          <strong style="font-size:13px;display:block;margin-bottom:8px">📦 Active Orders (1-Click Map Track)</strong>
          <div id="flt-orders-list" style="display:grid;gap:8px"></div>
        </div>
      </div>
      <div class="card">
        <div class="card-body">
          <strong style="font-size:13px;display:block;margin-bottom:8px">🛵 Delivery Partners Live Location</strong>
          <div id="flt-riders-list" style="display:grid;gap:8px"></div>
        </div>
      </div>
      <div class="card">
        <div class="card-body">
          <strong style="font-size:13px;display:block;margin-bottom:8px">🏢 All Admin Delivery Hubs</strong>
          <div id="flt-hubs-list" style="display:grid;gap:8px"></div>
        </div>
      </div>
    </div>
  `;

  const renderInspector = (orderId) => {
    const box = $('#flt-order-inspector', content);
    if (!box) return;
    const o = (latestData.activeOrders || []).find(x => x.id === Number(orderId));
    if (!o) { box.hidden = true; box.innerHTML = ''; return; }
    selectedOrderId = o.id;
    const addr = o.address || {};
    const steps = ['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'];
    const sIdx = steps.indexOf(o.status);
    box.hidden = false;
    box.innerHTML = `
      <div style="padding:12px 14px;border-radius:12px;background:#eff6ff;border:1.5px solid #93c5fd">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <strong style="font-size:14px;color:#1e3a8a">📦 Order #${o.id} · ${esc(o.customer_name || 'Customer')}</strong>
            <span class="pill pill-blue" style="margin-left:6px">${esc(o.status)}</span>
            <span class="pill pill-green" style="margin-left:4px">${money(o.total)} (${esc(o.payment_method)})</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-sm" id="flt-open-full-track">🗺️ Full Order Tracker</button>
            <button type="button" class="btn btn-outline btn-sm" id="flt-close-insp">×</button>
          </div>
        </div>
        <div style="font-size:11.5px;color:#334155;margin-top:6px">
          <strong>📍 Customer Address:</strong> ${esc([addr.line1, addr.city, addr.state, addr.pincode].filter(Boolean).join(', '))}${o.customer_phone ? ` · 📞 ${esc(o.customer_phone)}` : ''} ${o.cust_gps_shared ? '<span style="color:#15803d;font-weight:800">· Live GPS ✓</span>' : ''}
        </div>
        <div style="font-size:11.5px;color:#334155;margin-top:4px">
          <strong>🛍️ Items:</strong> ${(o.items || []).map(i => `${esc(i.title)} ×${i.quantity}`).join(', ')}
        </div>
        <div style="font-size:11.5px;color:#1e40af;margin-top:4px;font-weight:700">
          🛵 Assigned Rider: ${o.delivery_partner_name ? `${esc(o.delivery_partner_name)}${o.delivery_partner_phone ? ` (${esc(o.delivery_partner_phone)})` : ''}` : 'Unassigned'} · 📍 ${esc(o.dp_location_label || o.hub_name || 'At Hub')}${o.dp_eta_mins !== null && o.dp_eta_mins !== undefined ? ` · ~${o.dp_eta_mins}m ETA` : ''}
        </div>
        <div style="display:flex;gap:5px;margin-top:8px;flex-wrap:wrap">
          ${steps.map((st, idx) => `<span class="pill ${idx <= sIdx ? 'pill-green' : 'pill-dark'}" style="font-size:10px">${idx <= sIdx ? '✓ ' : ''}${st}</span>`).join('')}
        </div>
      </div>
    `;
    $('#flt-close-insp', box)?.addEventListener('click', () => { selectedOrderId = null; box.hidden = true; });
    $('#flt-open-full-track', box)?.addEventListener('click', () => openLiveTrackingModal(o.id));
  };

  fleetCtrl = mountFleetMap($('#adm-fleet-map-host', content), {
    ...latestData,
    onSelectOrder: (oid) => renderInspector(oid),
  });

  const paintLists = (data) => {
    latestData = data;
    $('#flt-hubs-cnt', content).textContent = `🏢 ${data.hubs.length} Hubs`;
    $('#flt-riders-cnt', content).textContent = `🛵 ${data.riders.length} Delivery Partners`;
    $('#flt-ords-cnt', content).textContent = `📦 ${data.activeOrders.length} Active Orders`;

    $('#flt-orders-list', content).innerHTML = data.activeOrders.length ? data.activeOrders.map(o => `
      <div style="padding:9px 11px;border:${selectedOrderId === o.id ? '2px solid #2563eb' : '1px solid var(--line)'};border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div>
          <strong>#${o.id} · ${esc(o.customer_name || 'Customer')}</strong> <span class="pill pill-blue" style="font-size:9.5px">${esc(o.status)}</span>
          <div style="font-size:11px;color:var(--muted);margin-top:2px">🛵 ${esc(o.delivery_partner_name || 'Unassigned')} · 📍 ${esc(o.dp_location_label || o.hub_name || 'Hub')}</div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-track-ord-map="${o.id}">🎯 Track on Map</button>
      </div>`).join('') : '<div style="font-size:12px;color:var(--muted)">No active orders right now.</div>';

    $('#flt-riders-list', content).innerHTML = data.riders.length ? data.riders.map(r => `
      <div style="padding:9px 11px;border:1px solid var(--line);border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div>
          <strong>🛵 ${esc(r.name)}</strong> ${r.activeOrderIds?.length ? `<span class="pill pill-blue" style="font-size:9.5px">Order #${r.activeOrderIds.join(', #')}</span>` : '<span class="pill pill-dark" style="font-size:9.5px">Available</span>'}
          <div style="font-size:11px;color:var(--muted);margin-top:2px">📍 ${esc(r.label)}${r.updatedAt ? ` · ${formatDate(r.updatedAt)}` : ''}</div>
        </div>
        <div style="display:flex;gap:5px">
          ${Number.isFinite(Number(r.lat)) ? `<button type="button" class="btn btn-outline btn-sm" data-focus-lat="${r.lat}" data-focus-lng="${r.lng}">🎯 Focus</button>` : '<span style="font-size:10px;color:var(--muted)">No GPS yet</span>'}
        </div>
      </div>`).join('') : '<div style="font-size:12px;color:var(--muted)">No Delivery Partner accounts yet.</div>';

    $('#flt-hubs-list', content).innerHTML = data.hubs.length ? data.hubs.map(h => `
      <div style="padding:9px 11px;border:1px solid var(--line);border-radius:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div>
          <strong>🏢 ${esc(h.name)}</strong>
          <div style="font-size:11px;color:var(--muted);margin-top:2px">${esc([h.address, h.city, h.pincode].filter(Boolean).join(', ') || `${h.lat}, ${h.lng}`)}</div>
        </div>
        <button type="button" class="btn btn-outline btn-sm" data-focus-lat="${h.lat}" data-focus-lng="${h.lng}">🎯 Focus</button>
      </div>`).join('') : '<div style="font-size:12px;color:var(--muted)">No Hubs created yet. Add Hubs in Orders & Fulfillment.</div>';

    $$('[data-track-ord-map]', content).forEach(b => b.addEventListener('click', () => {
      const oid = Number(b.dataset.trackOrdMap);
      fleetCtrl?.focusOrder(oid);
      renderInspector(oid);
    }));
    $$('[data-focus-lat]', content).forEach(b => b.addEventListener('click', () => {
      fleetCtrl?.focusPoint(Number(b.dataset.focusLat), Number(b.dataset.focusLng), 15);
    }));
    if (selectedOrderId) renderInspector(selectedOrderId);
  };
  paintLists(latestData);

  $('#flt-fit-all', content)?.addEventListener('click', () => fleetCtrl?.fitBounds());
  $('#flt-refresh-now', content)?.addEventListener('click', async () => {
    const fresh = await loadFleet();
    fleetCtrl?.update(fresh);
    paintLists(fresh);
    showToast('🗺️ Fleet map refreshed!');
  });
  fleetTimer = setInterval(async () => {
    if (state.tab !== 'fleet' || !$('#adm-fleet-map-host', content)) {
      clearInterval(fleetTimer);
      fleetCtrl?.destroy();
      return;
    }
    try {
      const fresh = await loadFleet();
      fleetCtrl?.update(fresh);
      paintLists(fresh);
    } catch {}
  }, 8000);
}

async function renderFestivalsTab(content) {
  const data = await api('/api/admin/festival');
  const active = data.active || {};
  const presets = data.presets || [];
  content.innerHTML = `
    <div class="card" style="margin-bottom:14px;border-left:4px solid ${esc(active.accentColor || '#2874f0')}">
      <div class="card-body" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div>
          <span class="pill pill-blue">${esc(active.badge || 'ACTIVE THEME')}</span>
          <h3 style="margin:6px 0 2px;font-size:16px">${esc(active.emoji || '🛍️')} ${esc(active.title || 'Standard SHOPNEX')}</h3>
          <div style="font-size:12px;color:var(--muted)">${esc(active.subtitle || '')}</div>
          ${active.couponCode ? `<div style="margin-top:6px;font-size:12px;font-weight:800;color:#15803d">🎟️ Active Promo: <code>${esc(active.couponCode)}</code> · ${Number(active.discountPct || 0)}% OFF (Max ₹${Number(active.maxDiscount || 0)}) · ${active.autoApply ? 'Auto-Applied at Checkout ✓' : 'Manual Coupon'}</div>` : ''}
        </div>
        <a href="/" target="_blank" rel="noopener" class="btn btn-lime btn-sm">Preview Live Storefront ↗</a>
      </div>
    </div>

    <div class="card" style="margin-bottom:14px">
      <div class="card-body">
        <strong style="font-size:13.5px;display:block;margin-bottom:4px">⚡ One-Click Festival UI/UX &amp; Offer Switcher</strong>
        <p style="font-size:11.5px;color:var(--muted);margin:0 0 12px">Kisi bhi festival par 1 click karein — poori website ka banner, header color, hero headline, aur checkout discount offer turant live change ho jayega!</p>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px">
          ${presets.map(p => {
            const isActive = p.festivalId === active.festivalId;
            return `<div style="border:${isActive ? `2px solid ${esc(p.accentColor)}` : '1px solid var(--line)'};border-radius:12px;overflow:hidden;background:#fff;display:flex;flex-direction:column">
              <div style="background:${esc(p.bannerBg)};color:#fff;padding:12px">
                <div style="font-size:22px;line-height:1">${esc(p.emoji)}</div>
                <strong style="display:block;font-size:13.5px;margin-top:6px">${esc(p.name)}</strong>
                <small style="font-size:10.5px;opacity:0.9">${p.couponCode ? `${esc(p.couponCode)} · ${p.discountPct}% OFF (Max ₹${p.maxDiscount})` : 'Classic Blue · No Festival Offer'}</small>
              </div>
              <div style="padding:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:auto">
                <span class="pill ${isActive ? 'pill-green' : 'pill-dark'}" style="font-size:10px">${isActive ? '✓ LIVE NOW' : 'READY'}</span>
                <button type="button" class="btn ${isActive ? 'btn-outline' : 'btn-primary'} btn-sm" data-activate-fest="${esc(p.festivalId)}">${isActive ? 'Re-Apply' : '⚡ Activate 1-Click'}</button>
              </div>
            </div>`;
          }).join('')}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-body">
        <strong style="font-size:13.5px;display:block;margin-bottom:10px">✏️ Customize Active Festival Text &amp; Offer</strong>
        <form class="form-stack" id="adm-fest-custom-form">
          <div class="form-grid">
            <div class="field"><label>Festival Headline</label><input name="title" value="${esc(active.title || '')}" required /></div>
            <div class="field"><label>Top Badge Text</label><input name="badge" value="${esc(active.badge || '')}" required /></div>
          </div>
          <div class="field"><label>Offer Subtitle</label><input name="subtitle" value="${esc(active.subtitle || '')}" required /></div>
          <div class="form-grid">
            <div class="field"><label>Coupon Code</label><input name="couponCode" value="${esc(active.couponCode || '')}" placeholder="e.g. NEWYEAR20" /></div>
            <div class="field"><label>Discount %</label><input name="discountPct" type="number" min="0" max="75" value="${Number(active.discountPct || 0)}" /></div>
            <div class="field"><label>Max Discount (₹)</label><input name="maxDiscount" type="number" min="0" max="25000" value="${Number(active.maxDiscount || 0)}" /></div>
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;cursor:pointer">
            <input type="checkbox" name="autoApply" ${active.autoApply ? 'checked' : ''} /> Auto-apply this festival discount automatically at Customer Checkout
          </label>
          <button type="submit" class="btn btn-primary" style="align-self:flex-start">Save Custom Festival Offer →</button>
        </form>
      </div>
    </div>
  `;

  $$('[data-activate-fest]', content).forEach(btn => btn.addEventListener('click', async () => {
    const festivalId = btn.dataset.activateFest;
    btn.disabled = true;
    try {
      const res = await api('/api/admin/festival', { method: 'PUT', body: JSON.stringify({ festivalId }) });
      showToast(`${res.active.emoji} ${res.active.name} UI/UX & Offer is now LIVE!`);
      renderFestivalsTab(content);
    } catch (err) {
      showToast(err.message);
      btn.disabled = false;
    }
  }));

  $('#adm-fest-custom-form', content)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api('/api/admin/festival', {
        method: 'PUT',
        body: JSON.stringify({
          festivalId: active.festivalId,
          title: fd.title,
          badge: fd.badge,
          subtitle: fd.subtitle,
          couponCode: fd.couponCode,
          discountPct: Number(fd.discountPct || 0),
          maxDiscount: Number(fd.maxDiscount || 0),
          autoApply: Boolean(fd.autoApply),
        }),
      });
      showToast('✓ Festival offer updated!');
      renderFestivalsTab(content);
    } catch (err) { showToast(err.message); }
  });
}

async function renderOrdersTab(content) {
  const isAdmin = state.user?.role === 'admin';
  const [data, payCfg] = await Promise.all([
    api('/api/orders'),
    isAdmin ? api('/api/admin/payment-settings').catch(() => ({ shippingFee: 0, freeShippingMin: 499 })) : Promise.resolve(null),
  ]);
  const partners = data.deliveryPartners || [];
  const hubs = data.hubs || [];

    const hub = (payCfg && payCfg.instantHub) || { hubLabel: 'SHOPNEX Dark Store', hubPincode: '452001', hubLat: 22.7196, hubLng: 75.8577, maxKm: 2 };
    content.innerHTML = `
    ${isAdmin ? `
    <div class="card" style="margin-bottom:14px">
      <div class="card-body">
        <strong style="font-size:13px;display:block;margin-bottom:4px">🏢 Admin Delivery Hubs (Visible Only to Admin &amp; Delivery Partners)</strong>
        <span style="font-size:11px;color:var(--muted);display:block;margin-bottom:10px">Jahan-jahan aap Hub create karenge, Delivery Man ko sabhi Hubs + Nearest Hub dikhega aur naye orders automatic nearest Hub se assign honge (Customer ko Hub nahi dikhega).</span>
        <form id="adm-new-hub-form" style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin-bottom:10px">
          <div class="field" style="margin:0;min-width:140px"><label style="font-size:10px">Hub Name</label><input name="name" required placeholder="e.g. Katni Main Hub" style="height:32px" /></div>
          <div class="field" style="margin:0;min-width:110px"><label style="font-size:10px">City</label><input name="city" placeholder="Katni" style="height:32px" /></div>
          <div class="field" style="margin:0;width:90px"><label style="font-size:10px">PIN</label><input name="pincode" placeholder="483334" style="height:32px" /></div>
          <div class="field" style="margin:0;min-width:160px;flex:1"><label style="font-size:10px">Address</label><input name="address" placeholder="Station Road, Katni" style="height:32px" /></div>
          <div class="field" style="margin:0;width:100px"><label style="font-size:10px">Lat</label><input id="adm-nhub-lat" name="lat" type="number" step="any" required placeholder="23.83" style="height:32px" /></div>
          <div class="field" style="margin:0;width:100px"><label style="font-size:10px">Lng</label><input id="adm-nhub-lng" name="lng" type="number" step="any" required placeholder="80.39" style="height:32px" /></div>
          <button type="button" class="btn btn-outline btn-sm" id="adm-nhub-gps" style="height:32px">📡 My GPS</button>
          <button type="submit" class="btn btn-primary btn-sm" style="height:32px">＋ Add Hub</button>
        </form>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${hubs.length ? hubs.map(h => `<span class="pill pill-blue" style="display:inline-flex;align-items:center;gap:6px">🏢 ${esc(h.name)} (${esc(h.city || h.pincode || '')}) <button type="button" data-del-hub="${h.id}" style="border:0;background:none;color:#dc2626;font-weight:900;cursor:pointer;padding:0">×</button></span>`).join('') : '<span style="font-size:11px;color:var(--muted)">No custom hubs created yet — add your Hub above!</span>'}
        </div>
      </div>
    </div>` : ''}
    ${payCfg ? `
    <div class="card" style="margin-bottom:14px">
      <div class="card-body">
        <form id="adm-dc-form" style="display:flex;flex-wrap:wrap;gap:12px;align-items:flex-end;justify-content:space-between">
          <div>
            <strong style="font-size:13px;display:block">🚚 Store Delivery Charge Settings</strong>
            <span style="font-size:11px;color:var(--muted)">Set global delivery charge (0 = Free Delivery). Per-product delivery charge can also be set inside Products → Edit.</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end">
            <div class="field" style="margin:0;min-width:140px">
              <label for="adm-dc-fee" style="font-size:10.5px">Delivery Charge (₹)</label>
              <input id="adm-dc-fee" name="shippingFee" type="number" min="0" required value="${Number(payCfg.shippingFee ?? 0)}" style="height:34px" />
            </div>
            <div class="field" style="margin:0;min-width:190px">
              <label for="adm-dc-min" style="font-size:10.5px">Free Above (₹, 0 = Always Charge)</label>
              <input id="adm-dc-min" name="freeShippingMin" type="number" min="0" required value="${Number(payCfg.freeShippingMin ?? 499)}" style="height:34px" />
            </div>
            <button type="submit" class="btn btn-primary btn-sm" style="height:34px;padding:0 14px">Save Delivery Charge</button>
          </div>
        </form>
        <hr style="border:none;border-top:1px solid var(--line);margin:12px 0" />
        <form id="adm-hub-form" style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;justify-content:space-between">
          <div>
            <strong style="font-size:13px;display:block">⚡ Blinkit-Style Instant Dark Store (Max 2 km Radius)</strong>
            <span style="font-size:11px;color:var(--muted)">Instant orders are strictly blocked beyond this radius (max 2 km).</span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end">
            <div class="field" style="margin:0;min-width:150px"><label style="font-size:10px">Dark Store Name</label><input name="hubLabel" required value="${esc(hub.hubLabel)}" style="height:32px" /></div>
            <div class="field" style="margin:0;width:95px"><label style="font-size:10px">Hub PIN</label><input name="hubPincode" required value="${esc(hub.hubPincode)}" style="height:32px" /></div>
            <div class="field" style="margin:0;width:110px"><label style="font-size:10px">Hub Lat</label><input id="adm-hub-lat" name="hubLat" type="number" step="any" required value="${Number(hub.hubLat)}" style="height:32px" /></div>
            <div class="field" style="margin:0;width:110px"><label style="font-size:10px">Hub Lng</label><input id="adm-hub-lng" name="hubLng" type="number" step="any" required value="${Number(hub.hubLng)}" style="height:32px" /></div>
            <div class="field" style="margin:0;width:85px"><label style="font-size:10px">Max km (≤2)</label><input name="maxKm" type="number" step="0.1" min="0.5" max="2" required value="${Number(hub.maxKm)}" style="height:32px" /></div>
            <button type="button" class="btn btn-outline btn-sm" id="adm-hub-gps" style="height:32px">📡 My GPS</button>
            <button type="submit" class="btn btn-lime btn-sm" style="height:32px;padding:0 12px">Save Hub</button>
          </div>
        </form>
      </div>
    </div>` : ''}

    <div class="card">
      <div class="card-body">
        <div class="toolbar">
          <div class="toolbar-left">
            <input class="input-search" id="adm-order-search" placeholder="Search #order or customer..." value="${esc(state.orderSearch)}" />
            <select class="select-input" id="adm-order-status">
              <option value="ALL" ${state.orderStatusFilter === 'ALL' ? 'selected' : ''}>All Orders</option>
              <option value="RETURNS" ${state.orderStatusFilter === 'RETURNS' ? 'selected' : ''}>🔁 Returns &amp; Refunds</option>
              ${['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED'].map(s => `<option value="${s}" ${state.orderStatusFilter === s ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
          </div>
          <span class="pill pill-blue" id="adm-order-count"></span>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Order</th><th>Customer &amp; Address</th><th>Items &amp; Total</th><th>Delivery Partner</th><th>Status &amp; Tracking</th></tr></thead>
            <tbody id="adm-orders-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  function paintOrders() {
    const filtered = data.orders.filter(o => {
      if (state.orderStatusFilter === 'RETURNS') {
        if (!o.return_status && !(Number(o.refund_amount || 0) > 0)) return false;
      } else if (state.orderStatusFilter !== 'ALL' && o.status !== state.orderStatusFilter) {
        return false;
      }
      const q = state.orderSearch.trim().toLowerCase();
      if (q && !`#${o.id} ${o.customer_name || ''} ${o.customer_email || ''} ${o.delivery_partner_name || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
    $('#adm-order-count', content).textContent = `${filtered.length} orders shown`;
    const tbody = $('#adm-orders-tbody', content);
    tbody.innerHTML = filtered.length ? filtered.map(o => {
      let addr = {};
      try { addr = JSON.parse(o.address_json || '{}'); } catch {}
      return `<tr>
        <td><strong>#${o.id}</strong><div style="font-size:10px;color:var(--muted)">${formatDate(o.created_at)}</div>${o.delivery_mode === 'INSTANT' ? '<div style="margin-top:3px"><span class="pill pill-green" style="font-size:9.5px">⚡ INSTANT</span></div>' : ''}${o.prescription_img ? `<div style="margin-top:3px"><a href="${esc(o.prescription_img)}" target="_blank" rel="noopener" class="pill pill-red" style="font-size:9.5px;text-decoration:none">℞ View Rx ↗</a></div>` : ''}</td>
        <td>
          <strong>${esc(o.customer_name || 'Customer')}</strong>
          <div style="font-size:10.5px;color:var(--muted)">${esc([addr.line1, addr.city, addr.pincode].filter(Boolean).join(', '))}</div>
          ${addr.phone ? `<div style="font-size:10px;color:var(--muted)">📞 ${esc(addr.phone)}</div>` : ''}
        </td>
        <td style="font-size:11px">
          ${(o.items || []).map(i => `${esc(i.title)} × ${i.quantity}`).join('<br/>')}
          <div style="margin-top:4px">
            <strong>${money(o.total)}</strong> · <span style="color:var(--muted)">${esc(o.payment_method)}</span>
            ${Number(o.wallet_used || 0) > 0 ? `<div style="font-size:10px;color:#15803d;font-weight:700">💳 Wallet Used: ${money(o.wallet_used)}</div>` : ''}
            ${o.payment_method && o.payment_method !== 'COD' && o.payment_method !== 'WALLET' ? `
              <div style="margin-top:4px;display:flex;gap:5px;align-items:center;flex-wrap:wrap">
                <span class="pill ${o.payment_status === 'PAID' ? 'pill-green' : o.payment_status === 'FAILED' ? 'pill-red' : 'pill-amber'}">${o.payment_status === 'PAID' ? '✓ PAID' : o.payment_status === 'FAILED' ? '✕ UNPAID' : '⏳ VERIFY UTR'}</span>
                ${o.payment_ref ? `<code style="font-size:10px;background:#f1f5f9;padding:1px 5px;border-radius:4px">${esc(o.payment_ref)}</code>` : ''}
                ${o.payment_status !== 'PAID' ? `<button class="btn btn-primary btn-sm" style="padding:2px 8px;font-size:10px" data-verify-pay="${o.id}" data-pay-next="PAID">✓ Verify Paid</button>` : `<button class="btn btn-outline btn-sm" style="padding:2px 8px;font-size:10px;color:var(--red)" data-verify-pay="${o.id}" data-pay-next="FAILED">Flag Unpaid</button>`}
              </div>` : ''}
          </div>
        </td>
        <td>
          <select class="select-input" style="height:30px;font-size:11px;min-width:155px" data-assign-dp="${o.id}">
            <option value="0">Unassigned</option>
            ${partners.map(dp => `<option value="${dp.id}" ${o.delivery_partner_id === dp.id ? 'selected' : ''}>🚚 ${esc(dp.name)}</option>`).join('')}
          </select>
          ${hubs.length ? `
            <select class="select-input" style="height:28px;font-size:10.5px;min-width:155px;margin-top:4px;background:#eff6ff;border-color:#bfdbfe" data-assign-hub="${o.id}" title="Parcel Pickup Hub">
              <option value="0">🏢 ${esc(o.hub_name || 'Select Pickup Hub')}</option>
              ${hubs.map(h => `<option value="${h.id}" ${o.hub_id === h.id ? 'selected' : ''}>🏢 ${esc(h.name)}</option>`).join('')}
            </select>` : (o.hub_name ? `<div style="font-size:10px;color:#1e3a8a;margin-top:3px;font-weight:700">🏢 Hub: ${esc(o.hub_name)}</div>` : '')}
          ${o.delivery_notes ? `<div style="font-size:10px;color:var(--muted);margin-top:3px">Note: ${esc(o.delivery_notes)}</div>` : ''}
        </td>
        <td>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <select class="select-input" style="height:30px;font-size:11px" data-adm-ostatus="${o.id}" data-prev="${esc(o.status)}">
              ${['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED'].map(s => `<option value="${s}" ${s === o.status ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
            <button class="btn btn-outline btn-sm" data-track-order="${o.id}" data-ref="${esc(o.external_ref || '')}" data-turl="${esc(o.tracking_url || '')}">${o.external_ref ? 'Ref: ' + esc(o.external_ref) : '+ Tracking'}</button>
            ${o.status !== 'CANCELLED' ? `<button class="btn btn-lime btn-sm" data-adm-livemap="${o.id}">📍 Live Map</button>` : ''}
          </div>
          ${o.dp_location_label ? `<div style="font-size:10px;color:var(--blue);margin-top:4px;font-weight:700">📡 ${esc(o.dp_location_label)} (${o.dp_eta_mins ?? '--'}m ETA)</div>` : ''}
          ${o.return_status || Number(o.refund_amount || 0) > 0 ? `
            <div style="margin-top:6px;padding:7px 9px;border-radius:8px;background:${Number(o.refund_amount || 0) > 0 ? '#ecfdf5' : '#fffbeb'};border:1px solid ${Number(o.refund_amount || 0) > 0 ? '#86efac' : '#fde68a'};font-size:10.5px">
              <div style="font-weight:800;color:${Number(o.refund_amount || 0) > 0 ? '#166534' : '#92400e'}">
                🔁 ${esc(o.return_type || 'RETURN')}: ${esc((o.return_status || 'COMPLETED').replace(/_/g, ' '))}
              </div>
              ${o.return_reason ? `<div style="color:#475569;margin-top:2px">Reason: ${esc(o.return_reason)}</div>` : ''}
              ${Number(o.refund_amount || 0) > 0 ? `
                <div style="color:#15803d;font-weight:800;margin-top:4px">✓ ${money(o.refund_amount)} Transferred to Wallet (${esc(o.refunded_by || 'Admin')})</div>
              ` : (o.status !== 'CANCELLED' ? `
                <div style="display:flex;gap:5px;align-items:center;margin-top:5px;flex-wrap:wrap">
                  <input type="number" min="1" max="${Number(o.total)}" step="1" value="${Math.round(Number(o.total))}" id="adm-refund-amt-${o.id}" style="width:80px;height:28px;border:1px solid #cbd5e1;border-radius:6px;padding:0 6px;font-size:11px;font-weight:700" />
                  <button type="button" class="btn btn-primary btn-sm" style="padding:3px 9px;font-size:10.5px" data-refund-wallet="${o.id}">💸 Transfer Refund to Wallet</button>
                </div>
              ` : '')}
            </div>` : ''}
        </td>
      </tr>`;
    }).join('') : '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:24px">No orders match this filter.</td></tr>';

    $$('[data-refund-wallet]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      const oid = Number(btn.dataset.refundWallet);
      const amtInput = $(`#adm-refund-amt-${oid}`, tbody);
      const amount = Number(amtInput?.value || 0);
      if (!Number.isFinite(amount) || amount <= 0) return showToast('Enter a valid refund amount.');
      btn.disabled = true;
      btn.textContent = 'Transferring...';
      try {
        const res = await api(`/api/admin/orders/${oid}/refund-wallet`, {
          method: 'POST',
          body: JSON.stringify({ amount }),
        });
        showToast(`✓ ₹${res.refundAmount} transferred to Customer Wallet on behalf of Admin!${res.emailSent ? ' (Email sent)' : ''}`);
        renderOrdersTab(content);
      } catch (err) {
        showToast(err.message);
        btn.disabled = false;
        btn.textContent = '💸 Transfer Refund to Wallet';
      }
    }));

    $$('[data-verify-pay]', tbody).forEach(btn => btn.addEventListener('click', async () => {
      try {
        await api(`/api/orders/${btn.dataset.verifyPay}/payment-status`, { method: 'PATCH', body: JSON.stringify({ paymentStatus: btn.dataset.payNext }) });
        showToast(btn.dataset.payNext === 'PAID' ? `✓ Order #${btn.dataset.verifyPay} payment verified as PAID` : `Order #${btn.dataset.verifyPay} flagged FAILED`);
        renderOrdersTab(content);
      } catch (err) { showToast(err.message); }
    }));

    $$('[data-assign-dp]', tbody).forEach(sel => sel.addEventListener('change', async () => {
      try {
        await api(`/api/orders/${sel.dataset.assignDp}/assign-delivery`, { method: 'PATCH', body: JSON.stringify({ partnerId: Number(sel.value) || null }) });
        showToast('Delivery Partner updated.');
        renderOrdersTab(content);
      } catch (err) { showToast(err.message); }
    }));
    $$('[data-assign-hub]', tbody).forEach(sel => sel.addEventListener('change', async () => {
      const hubId = Number(sel.value);
      if (!hubId) return;
      try {
        await api(`/api/admin/orders/${sel.dataset.assignHub}/hub`, { method: 'PATCH', body: JSON.stringify({ hubId }) });
        showToast('🏢 Parcel Pickup Hub updated!');
        renderOrdersTab(content);
      } catch (err) { showToast(err.message); }
    }));

    $$('[data-adm-ostatus]', tbody).forEach(sel => sel.addEventListener('change', async () => {
      try {
        await api(`/api/orders/${sel.dataset.admOstatus}/status`, { method: 'PATCH', body: JSON.stringify({ status: sel.value }) });
        showToast(`Order #${sel.dataset.admOstatus} moved to ${sel.value}`);
        renderOrdersTab(content);
      } catch (err) {
        sel.value = sel.dataset.prev;
        showToast(err.message);
      }
    }));

    $$('[data-track-order]', tbody).forEach(btn => btn.addEventListener('click', () => {
      openFulfillmentModal(Number(btn.dataset.trackOrder), btn.dataset.ref, btn.dataset.turl, content);
    }));
    $$('[data-adm-livemap]', tbody).forEach(btn => btn.addEventListener('click', () => {
      openAdminLiveMapModal(Number(btn.dataset.admLivemap), content);
    }));
  }

  paintOrders();
  $('#adm-order-search').addEventListener('input', (e) => { state.orderSearch = e.target.value; paintOrders(); });
  $('#adm-order-status').addEventListener('change', (e) => { state.orderStatusFilter = e.target.value; paintOrders(); });
  $('#adm-nhub-gps')?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Browser GPS unavailable.');
    navigator.geolocation.getCurrentPosition((pos) => {
      $('#adm-nhub-lat').value = Number(pos.coords.latitude.toFixed(6));
      $('#adm-nhub-lng').value = Number(pos.coords.longitude.toFixed(6));
      showToast('📍 Hub GPS filled — click + Add Hub!');
    }, () => showToast('Location permission denied.'));
  });
  $('#adm-new-hub-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api('/api/admin/hubs', {
        method: 'POST',
        body: JSON.stringify({ name: fd.name, city: fd.city, pincode: fd.pincode, address: fd.address, lat: Number(fd.lat), lng: Number(fd.lng) }),
      });
      showToast(`🏢 Hub "${fd.name}" created & shared with Delivery Partners!`);
      renderOrdersTab(content);
    } catch (err) { showToast(err.message); }
  });
  $$('[data-del-hub]', content).forEach(btn => btn.addEventListener('click', async () => {
    try {
      await api(`/api/admin/hubs/${btn.dataset.delHub}`, { method: 'DELETE' });
      showToast('Hub removed.');
      renderOrdersTab(content);
    } catch (err) { showToast(err.message); }
  }));
  $('#adm-hub-gps')?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Browser GPS unavailable.');
    navigator.geolocation.getCurrentPosition((pos) => {
      $('#adm-hub-lat').value = Number(pos.coords.latitude.toFixed(6));
      $('#adm-hub-lng').value = Number(pos.coords.longitude.toFixed(6));
      showToast('📍 Hub GPS filled — click Save Hub to apply!');
    }, () => showToast('Location permission denied.'));
  });
  $('#adm-hub-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api('/api/admin/payment-settings', {
        method: 'PUT',
        body: JSON.stringify({
          instantHub: {
            hubLabel: fd.hubLabel,
            hubPincode: fd.hubPincode,
            hubLat: Number(fd.hubLat),
            hubLng: Number(fd.hubLng),
            maxKm: Math.min(2, Math.max(0.5, Number(fd.maxKm || 2))),
          },
        }),
      });
      showToast('⚡ Dark Store 2 km Hub updated!');
    } catch (err) { showToast(err.message); }
  });
  $('#adm-dc-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const shippingFee = Math.max(0, Math.round(Number(fd.get('shippingFee') || 0)));
    const rawMin = String(fd.get('freeShippingMin') ?? '').trim();
    const freeShippingMin = rawMin === '' ? 499 : Math.max(0, Math.round(Number(rawMin)));
    try {
      await api('/api/admin/payment-settings', {
        method: 'PUT',
        body: JSON.stringify({ shippingFee, freeShippingMin }),
      });
      showToast(shippingFee === 0 ? 'Delivery Charge set to FREE (₹0)!' : `Delivery Charge updated to ₹${shippingFee}${freeShippingMin > 0 ? ` (Free above ₹${freeShippingMin})` : ' (Always charged)'}.`);
    } catch (err) {
      showToast(err.message);
    }
  });
}

function openFulfillmentModal(orderId, currentRef, currentUrl, content) {
  openModal(`
    <div class="modal-head">
      <h2>External / Flipkart Tracking — Order #${orderId}</h2>
      <button class="close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
      <form class="form-stack" id="fulfill-form">
        <div class="field"><label>External / Flipkart Order Ref or AWB</label><input name="externalRef" value="${esc(currentRef)}" placeholder="e.g. OD33019284710 or AWB123456" /></div>
        <div class="field"><label>Tracking Link (Optional)</label><input name="trackingUrl" type="url" value="${esc(currentUrl)}" placeholder="https://www.flipkart.com/..." /></div>
        <div class="form-error" id="fulfill-err"></div>
        <button class="btn btn-primary" type="submit" style="height:40px">Save Tracking Info →</button>
      </form>
    </div>
  `);
  $('#fulfill-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      await api(`/api/orders/${orderId}/fulfillment`, { method: 'PATCH', body: JSON.stringify(form) });
      closeModal();
      showToast(`Tracking updated for Order #${orderId}`);
      renderOrdersTab(content);
    } catch (err) { $('#fulfill-err').textContent = err.message; }
  });
}

async function openAdminLiveMapModal(orderId, content) {
  let simTimer = null;
  let pollTimer = null;
  let mapCtrl = null;
  let layoutReady = false;
  let lastRouteKey = '';

  const stopTimers = () => {
    if (simTimer) { clearInterval(simTimer); simTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (mapCtrl) { mapCtrl.destroy(); mapCtrl = null; }
  };

  openModal(`
    <div class="modal-head">
      <h2>Real Street GPS Tracking — Order #${orderId}</h2>
      <button class="close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body" id="adm-map-body">
      <div>Loading real street map...</div>
    </div>
  `, true);

  $('#admin-overlay')?.addEventListener('click', (e) => { if (e.target.id === 'admin-overlay') stopTimers(); });
  $('.close-btn', modalRoot)?.addEventListener('click', stopTimers);

  async function renderMap() {
    const body = $('#adm-map-body');
    if (!body) { stopTimers(); return; }
    const t = await api(`/api/orders/${orderId}/tracking`);
    if (!layoutReady) {
      layoutReady = true;
      body.innerHTML = `
        <div id="adm-real-map"></div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px">
          <div>
            <strong id="adm-map-lbl">📍 ${esc(t.locationLabel)}</strong>
            <div id="adm-map-sub" style="font-size:11px;color:var(--muted)">Status: ${esc(t.status)} · ETA: ~${t.etaMins} mins · ${t.custGpsShared ? 'Customer Live GPS ✓' : 'PIN Approx'}</div>
          </div>
          <div style="display:flex;gap:7px;flex-wrap:wrap">
            ${!['DELIVERED', 'CANCELLED'].includes(t.status) ? `<button class="btn btn-primary btn-sm" id="adm-sim-rider">${simTimer ? '🚗 Simulating...' : '🚗 Simulate Rider Movement'}</button>` : ''}
            <a class="btn btn-outline btn-sm" id="adm-gmap-link" href="https://www.google.com/maps/dir/?api=1&destination=${t.destLat},${t.destLng}" target="_blank" rel="noopener">🧭 Google Maps ↗</a>
          </div>
        </div>
      `;
      mapCtrl = mountRealMap($('#adm-real-map', body), {
        hubLat: t.hubLat, hubLng: t.hubLng, hubLabel: t.hubLabel, showHub: t.showHub !== false,
        destLat: t.destLat, destLng: t.destLng, custGpsShared: t.custGpsShared,
        dpLat: t.dpLat, dpLng: t.dpLng, dpLabel: t.deliveryPartnerName || 'Delivery Boy',
      });
      $('#adm-sim-rider', body)?.addEventListener('click', () => {
        if (simTimer) return;
        let step = 0;
        const labels = ['Dispatched from Hub', 'On Main Road', 'Near Sector Cross', 'Entering Delivery Area', 'At Customer Gate'];
        simTimer = setInterval(async () => {
          step++;
          const ratio = Math.min(1, step / labels.length);
          const lat = Number((t.hubLat + (t.destLat - t.hubLat) * ratio).toFixed(5));
          const lng = Number((t.hubLng + (t.destLng - t.hubLng) * ratio).toFixed(5));
          try {
            await api(`/api/orders/${orderId}/location`, { method: 'POST', body: JSON.stringify({ lat, lng, label: labels[step - 1], autoEta: true }) });
            if (step >= labels.length) {
              clearInterval(simTimer); simTimer = null;
              showToast('Simulation finished!');
              renderOrdersTab(content);
            }
            await renderMap();
          } catch { clearInterval(simTimer); simTimer = null; }
        }, 1500);
      });
    }
    const lblEl = $('#adm-map-lbl', body);
    const subEl = $('#adm-map-sub', body);
    if (lblEl) lblEl.textContent = `📍 ${t.locationLabel}`;
    if (subEl) subEl.textContent = `Status: ${t.status} · ${t.distanceKm !== null && t.distanceKm !== undefined ? `${t.distanceKm} km · ` : ''}ETA: ~${t.etaMins} mins · ${t.custGpsShared ? 'Customer Live GPS ✓' : 'PIN Approx'}`;
    mapCtrl?.update({
      hubLat: t.hubLat, hubLng: t.hubLng, destLat: t.destLat, destLng: t.destLng,
      custGpsShared: t.custGpsShared, dpLat: t.dpLat, dpLng: t.dpLng,
    });
    const rKey = `${Number(t.dpLat).toFixed(4)},${Number(t.dpLng).toFixed(4)}->${Number(t.destLat).toFixed(4)},${Number(t.destLng).toFixed(4)}`;
    if (rKey !== lastRouteKey) {
      lastRouteKey = rKey;
      try {
        const route = await api(`/api/orders/${orderId}/route`);
        if (Array.isArray(route.points) && route.points.length >= 2) mapCtrl?.update({ routePoints: route.points });
      } catch {}
    }
  }

  await renderMap();
  pollTimer = setInterval(renderMap, 3000);
}

async function renderReviewsTab(content) {
  const data = await api('/api/admin/reviews');
  content.innerHTML = `
    <div class="card">
      <div class="card-head"><h2>Customer Reviews (${data.reviews.length})</h2></div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Product</th><th>Reviewer</th><th>Rating</th><th>Review</th><th>Date</th><th>Action</th></tr></thead>
          <tbody>
            ${data.reviews.length ? data.reviews.map(r => `
              <tr>
                <td><strong>${esc(r.product_title)}</strong></td>
                <td>${esc(r.user_name)}</td>
                <td><span class="pill pill-green">★ ${r.rating}</span></td>
                <td><strong>${esc(r.title)}</strong><div style="font-size:11px;color:var(--muted)">${esc(r.comment)}</div></td>
                <td>${formatDate(r.created_at)}</td>
                <td><button class="btn btn-danger btn-sm" data-del-rev="${r.id}">Delete</button></td>
              </tr>`).join('') : '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:24px">No reviews yet.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;

  $$('[data-del-rev]', content).forEach(btn => btn.addEventListener('click', async () => {
    await api(`/api/admin/reviews/${btn.dataset.delRev}`, { method: 'DELETE' });
    showToast('Review deleted & product rating recalculated.');
    renderReviewsTab(content);
  }));
}

async function renderEmailSettingsTab(content) {
  const [cfg, payCfg] = await Promise.all([api('/api/admin/email-settings'), api('/api/admin/payment-settings')]);
  const prov = cfg.provider || 'gmail';
  content.innerHTML = `
    <div class="split-grid">
      <div class="card">
        <div class="card-head">
          <h2>Email &amp; OTP Provider</h2>
          <span class="pill ${cfg.configured ? 'pill-green' : 'pill-amber'}">${cfg.configured ? `${esc(prov.toUpperCase())} CONNECTED` : 'PREVIEW MODE'}</span>
        </div>
        <div class="card-body">
          <form class="form-stack" id="gmail-cfg-form">
            <div class="field">
              <label for="email-provider">Email Delivery Provider</label>
              <select id="email-provider" name="provider">
                <option value="apps_script" ${prov === 'apps_script' ? 'selected' : ''}>Gmail via Apps Script (HTTPS — Best for Render Free!)</option>
                <option value="gmail" ${prov === 'gmail' ? 'selected' : ''}>Gmail App Password (SMTP — Local / Paid Server)</option>
                <option value="brevo" ${prov === 'brevo' ? 'selected' : ''}>Brevo API (Free 300/day — Best Primary Inbox)</option>
                <option value="resend" ${prov === 'resend' ? 'selected' : ''}>Resend API (Custom Domain Primary Inbox)</option>
              </select>
            </div>
            <div class="field">
              <label for="smtp-user">Sender Email Address</label>
              <input id="smtp-user" name="smtpUser" type="email" value="${esc(cfg.smtpUser)}" placeholder="yourstore@gmail.com" />
            </div>
            <div class="field" id="smtp-pass-wrap" ${prov !== 'gmail' ? 'hidden' : ''}>
              <label for="smtp-pass">16-Digit Google App Password ${cfg.hasPassword ? '(Saved — leave blank to keep existing)' : ''}</label>
              <input id="smtp-pass" name="smtpPass" type="password" placeholder="xxxx xxxx xxxx xxxx" />
            </div>
            <div class="field" id="api-key-wrap" ${prov === 'gmail' ? 'hidden' : ''}>
              <label for="email-api-key" id="api-key-label">${prov === 'apps_script' ? 'Google Apps Script Web App URL' : 'Provider API Key'} ${cfg.hasApiKey ? '(Saved — leave blank to keep existing)' : ''}</label>
              <input id="email-api-key" name="apiKey" type="${prov === 'apps_script' ? 'url' : 'password'}" placeholder="${prov === 'apps_script' ? 'https://script.google.com/macros/s/.../exec' : 'xkeysib-... or re_...'}" />
            </div>
            <div class="field">
              <label for="smtp-name">Display Sender Name</label>
              <input id="smtp-name" name="fromName" value="${esc(cfg.fromName || 'SHOPNEX')}" placeholder="SHOPNEX" />
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer">
              <input type="checkbox" name="allowPreview" ${cfg.allowPreview ? 'checked' : ''} />
              Allow on-screen preview OTP if email provider is not configured
            </label>
            <div style="font-size:11px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:7px 10px">🔒 <strong>Security Tip:</strong> Public website par hamesha email provider active rakhein aur preview OFF rakhein taaki kisi aur ka OTP screen par na dikhe.</div>
            <div class="form-error" id="gmail-cfg-err"></div>
            <button class="btn btn-primary" type="submit" style="height:41px">Save Email OTP Settings →</button>
          </form>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Stop Spam &amp; Hide Personal Gmail</h2></div>
        <div class="card-body">
          <div style="margin:0 0 10px;padding:9px 11px;border-radius:9px;background:#fef2f2;border:1px solid #fecaca;font-size:11.5px;color:#991b1b;line-height:1.5">
            <strong>⚠️ Personal Gmail Kyu Dikh Rahi Thi &amp; Spam Kyu Hota Hai:</strong>
            <ul style="margin:5px 0 0;padding-left:16px;display:grid;gap:4px">
              <li>Personal <code>@gmail.com</code> (jaise <code>gargk2257@gmail.com</code>) par Google asli email ID hide nahi karne deta, aur automated OTP/order mails bhejne par Gmail use <strong>Spam</strong> me daalta hai.</li>
              <li><strong>Fix 1 (Personal Gmail Hide Karo):</strong> Naya free store Gmail (e.g. <code>shopnex.orders@gmail.com</code>) bana kar uspe Apps Script deploy karein, ya <strong>Brevo API</strong> use karein!</li>
              <li><strong>Fix 2 (Sender Name SHOPNEX Set Karo):</strong> Neeche diya updated Apps Script (jisme <code>name: d.fromName || 'SHOPNEX'</code> hai) paste karke <strong>Deploy → Manage deployments → Edit (New version)</strong> zaroor karein.</li>
            </ul>
          </div>
          <ol style="margin:0 0 10px;padding-left:18px;display:grid;gap:6px;font-size:11.5px;color:#475569;line-height:1.5">
            <li><strong>Best for Primary Inbox (Brevo Free):</strong> <code>app.brevo.com</code> par free account bana kar apna store Gmail verify karein → <strong>SMTP &amp; API → API Keys → Generate new API key (<code>xkeysib-...</code>)</strong> paste karein.</li>
            <li><strong>Ya Updated Apps Script Code Paste Karein (Sender Name = SHOPNEX):</strong></li>
          </ol>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
            <strong style="font-size:11px;color:#0f172a">Apps Script Code v2 (SHOPNEX Name Fix):</strong>
            <button type="button" class="btn btn-outline btn-sm" id="copy-apps-script" style="padding:3px 9px;font-size:10.5px">📋 Copy Code</button>
          </div>
          <pre id="apps-script-code" style="margin:0 0 14px;padding:10px;border-radius:8px;background:#0f172a;color:#e2e8f0;font-size:10.5px;overflow:auto;line-height:1.45">function allowGmail() { GmailApp.getAliases(); }
function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);
    GmailApp.sendEmail(d.to, d.subject, d.text, { name: d.fromName || 'SHOPNEX', htmlBody: d.html });
    return ContentService.createTextOutput(JSON.stringify({ ok: true, scriptVer: 2 })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: err.message })).setMimeType(ContentService.MimeType.JSON);
  }
}</pre>
          <form class="form-stack" id="gmail-test-form" style="padding-top:12px;border-top:1px solid var(--line)">
            <div class="field">
              <label for="test-email-to">Send Test OTP Email To</label>
              <input id="test-email-to" name="to" type="email" required value="${esc(state.user.email)}" placeholder="customer@gmail.com" />
            </div>
            <button class="btn btn-lime" type="submit" style="height:39px">✉️ Send Test OTP Email</button>
            <div id="test-email-status" style="font-size:12px;font-weight:700;min-height:16px"></div>
          </form>
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head">
        <h2>💳 Own UPI QR Payment Gateway &amp; Tax Invoice Setup</h2>
        <span class="pill pill-green">${esc(payCfg.upiId)}</span>
      </div>
      <div class="card-body">
        <form class="form-stack" id="pay-cfg-form">
          <div class="form-grid">
            <div class="field">
              <label for="pay-upi-id">Your Business / Personal UPI ID (GPay, PhonePe, Paytm)</label>
              <input id="pay-upi-id" name="upiId" required value="${esc(payCfg.upiId)}" placeholder="yourname@okicici or mobile@ybl" />
            </div>
            <div class="field">
              <label for="pay-merch-name">Store / Merchant Name (Shown on UPI QR &amp; PDF Invoice)</label>
              <input id="pay-merch-name" name="merchantName" required value="${esc(payCfg.merchantName)}" placeholder="SHOPNEX Commerce" />
            </div>
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="pay-gstin">GSTIN / Tax Registration No. (Shown on Invoice)</label>
              <input id="pay-gstin" name="gstin" value="${esc(payCfg.gstin)}" placeholder="23AABCS1429B1Z5" />
            </div>
            <div class="field">
              <label for="pay-ship-fee">Delivery Charge (₹) — Set 0 for Free Delivery</label>
              <input id="pay-ship-fee" name="shippingFee" type="number" min="0" value="${Number(payCfg.shippingFee ?? 0)}" />
            </div>
          </div>
          <div class="field" style="max-width:340px">
            <label for="pay-free-min">Free Delivery Above (₹, 0 = Always Charge)</label>
            <input id="pay-free-min" name="freeShippingMin" type="number" min="0" value="${Number(payCfg.freeShippingMin ?? 499)}" />
          </div>
          <div class="form-error" id="pay-cfg-err"></div>
          <div><button class="btn btn-primary" type="submit" style="height:40px">Save UPI Gateway &amp; Delivery Fee →</button></div>
        </form>
      </div>
    </div>
  `;

  $('#pay-cfg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#pay-cfg-err');
    errEl.textContent = '';
    const fd = new FormData(e.currentTarget);
    const rawMin = String(fd.get('freeShippingMin') ?? '').trim();
    try {
      await api('/api/admin/payment-settings', {
        method: 'PUT',
        body: JSON.stringify({
          upiId: fd.get('upiId'),
          merchantName: fd.get('merchantName'),
          gstin: fd.get('gstin'),
          shippingFee: Math.max(0, Math.round(Number(fd.get('shippingFee') || 0))),
          freeShippingMin: rawMin === '' ? 499 : Math.max(0, Math.round(Number(rawMin))),
        }),
      });
      showToast('UPI QR & Invoice settings saved!');
      renderEmailSettingsTab(content);
    } catch (err) { errEl.textContent = err.message; }
  });

  $('#email-provider').addEventListener('change', (e) => {
    const val = e.target.value;
    const isGmail = val === 'gmail';
    const isScript = val === 'apps_script';
    $('#smtp-pass-wrap').hidden = !isGmail;
    $('#api-key-wrap').hidden = isGmail;
    const keyInp = $('#email-api-key');
    const keyLbl = $('#api-key-label');
    if (keyInp) {
      keyInp.type = isScript ? 'url' : 'password';
      keyInp.placeholder = isScript ? 'https://script.google.com/macros/s/.../exec' : 'xkeysib-... or re_...';
    }
    if (keyLbl) keyLbl.textContent = `${isScript ? 'Google Apps Script Web App URL' : 'Provider API Key'}${cfg.hasApiKey ? ' (Saved — leave blank to keep existing)' : ''}`;
  });

  $('#gmail-cfg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#gmail-cfg-err').textContent = '';
    const fd = new FormData(e.currentTarget);
    try {
      await api('/api/admin/email-settings', {
        method: 'PUT',
        body: JSON.stringify({
          provider: fd.get('provider'),
          smtpUser: fd.get('smtpUser'),
          smtpPass: fd.get('smtpPass'),
          apiKey: fd.get('apiKey'),
          fromName: fd.get('fromName'),
          allowPreview: fd.get('allowPreview') === 'on',
        }),
      });
      showToast('Email OTP settings saved!');
      renderEmailSettingsTab(content);
    } catch (err) { $('#gmail-cfg-err').textContent = err.message; }
  });

  $('#copy-apps-script')?.addEventListener('click', async () => {
    const code = $('#apps-script-code')?.textContent || '';
    try { await navigator.clipboard.writeText(code); showToast('📋 Updated Apps Script v2 code copied!'); }
    catch { showToast('Select & copy the Apps Script code box.'); }
  });

  $('#gmail-test-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type="submit"]', e.currentTarget);
    const statusEl = $('#test-email-status');
    btn.disabled = true;
    btn.textContent = 'Sending test email...';
    if (statusEl) { statusEl.textContent = ''; statusEl.style.color = '#475569'; }
    try {
      const res = await api('/api/admin/email-test', { method: 'POST', body: JSON.stringify({ to: $('#test-email-to').value.trim() }) });
      if (statusEl) {
        statusEl.textContent = res.outdatedAppsScript ? res.message : `✓ ${res.message}`;
        statusEl.style.color = res.outdatedAppsScript ? '#b45309' : '#15803d';
      }
      showToast(res.message);
    } catch (err) {
      if (statusEl) { statusEl.textContent = `✕ ${err.message}`; statusEl.style.color = '#dc2626'; }
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '✉️ Send Test OTP Email';
    }
  });
}

async function renderSupportTab(content) {
  let activeTicketId = null;
  let statusFilter = 'ALL';
  const res = await api('/api/support/tickets');
  let tickets = res.tickets || [];
  if (tickets.length) activeTicketId = tickets[0].id;

  const badgeClass = (st) => st === 'RESOLVED' ? 'pill-green' : st === 'IN_PROGRESS' ? 'pill-blue' : 'pill-amber';
  const fmtTime = (val) => {
    const raw = String(val || '');
    const norm = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
    const d = new Date(norm);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  };

  content.innerHTML = `
    <div class="adm-support-grid">
      <div class="card">
        <div class="card-head">
          <h2>Customer Tickets (<span id="adm-tkt-cnt">${tickets.length}</span>)</h2>
          <select id="adm-tkt-filter" class="select-input" style="height:32px;font-size:11px">
            <option value="ALL">All</option>
            <option value="OPEN">Open</option>
            <option value="IN_PROGRESS">In Progress</option>
            <option value="RESOLVED">Resolved</option>
          </select>
        </div>
        <div class="card-body">
          <div class="adm-ticket-list" id="adm-ticket-list"></div>
        </div>
      </div>

      <div class="card" id="adm-ticket-detail">
        <div class="card-body" style="color:var(--muted)">Select a customer message to view and reply.</div>
      </div>
    </div>
  `;

  async function renderTicketDetail() {
    const detail = $('#adm-ticket-detail', content);
    if (!activeTicketId) {
      detail.innerHTML = '<div class="card-body" style="color:var(--muted)">No customer support tickets yet.</div>';
      return;
    }
    try {
      const data = await api(`/api/support/tickets/${activeTicketId}/messages`);
      const t = data.ticket;
      const msgs = data.messages || [];
      detail.innerHTML = `
        <div class="card-head">
          <div>
            <h2>#${t.id} · ${esc(t.subject)}</h2>
            <div style="font-size:11px;color:var(--muted);margin-top:2px">
              Customer: <strong>${esc(t.customer_name)}</strong> (${esc(t.customer_email)}${t.customer_phone ? ` · ${esc(t.customer_phone)}` : ''})
              ${t.order_id ? ` · <strong>Order #${t.order_id}</strong>` : ''} · Category: ${esc(t.category)}
            </div>
          </div>
          <select id="adm-tkt-status-sel" class="select-input" style="height:34px">
            ${['OPEN', 'IN_PROGRESS', 'RESOLVED'].map(s => `<option value="${s}" ${t.status === s ? 'selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        <div class="card-body">
          <div class="adm-chat-thread" id="adm-chat-thread">
            ${msgs.map(m => {
              const isStaff = ['admin', 'manager'].includes(m.sender_role);
              return `
                <div class="adm-chat-msg ${isStaff ? 'staff' : 'customer'}">
                  <div class="adm-chat-meta">${isStaff ? (m.sender_role === 'admin' ? '🛡️ Admin' : '🧭 Manager') : '👤 Customer'} · ${esc(m.sender_name)} · ${esc(fmtTime(m.created_at))}</div>
                  <div>${esc(m.message)}</div>
                </div>`;
            }).join('')}
          </div>
          <form class="form-stack" id="adm-reply-form">
            <div style="display:flex;gap:8px">
              <input id="adm-reply-input" required maxlength="1000" placeholder="Reply to ${esc(t.customer_name)} as Admin..." style="flex:1;height:40px;border:1px solid #cbd5e1;border-radius:8px;padding:0 12px;font-size:12.5px" />
              <button class="btn btn-primary" type="submit">Send Reply →</button>
            </div>
          </form>
        </div>
      `;
      const thread = $('#adm-chat-thread', detail);
      if (thread) thread.scrollTop = thread.scrollHeight;

      $('#adm-tkt-status-sel', detail)?.addEventListener('change', async (e) => {
        try {
          await api(`/api/support/tickets/${t.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) });
          showToast(`Ticket #${t.id} marked ${e.target.value}`);
          const latest = await api('/api/support/tickets');
          tickets = latest.tickets || [];
          renderTicketList();
        } catch (err) { showToast(err.message); }
      });

      $('#adm-reply-form', detail)?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const inp = $('#adm-reply-input', detail);
        const msg = inp.value.trim();
        if (!msg) return;
        const btn = $('button[type="submit"]', e.currentTarget);
        btn.disabled = true;
        try {
          await api(`/api/support/tickets/${t.id}/messages`, { method: 'POST', body: JSON.stringify({ message: msg }) });
          showToast('Reply sent to customer!');
          const latest = await api('/api/support/tickets');
          tickets = latest.tickets || [];
          renderTicketList();
          await renderTicketDetail();
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
    } catch (err) {
      detail.innerHTML = `<div class="card-body" style="color:var(--red)">${esc(err.message)}</div>`;
    }
  }

  function renderTicketList() {
    const listEl = $('#adm-ticket-list', content);
    const filtered = statusFilter === 'ALL' ? tickets : tickets.filter(t => t.status === statusFilter);
    $('#adm-tkt-cnt', content).textContent = filtered.length;
    if (!filtered.length) {
      listEl.innerHTML = '<div style="font-size:12px;color:var(--muted);padding:10px">No tickets in this filter.</div>';
      return;
    }
    listEl.innerHTML = filtered.map(t => `
      <button type="button" class="adm-ticket-item ${t.id === activeTicketId ? 'active' : ''}" data-adm-tkt="${t.id}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong style="font-size:12px">#${t.id} · ${esc(t.customer_name || 'Customer')}</strong>
          <span class="pill ${badgeClass(t.status)}">${esc(t.status)}</span>
        </div>
        <div style="font-size:11.5px;font-weight:700;color:var(--ink);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t.subject)}</div>
        <div style="font-size:10.5px;color:var(--muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${t.order_id ? `Order #${t.order_id} · ` : ''}${esc(t.last_message || '')}</div>
      </button>
    `).join('');
    $$('[data-adm-tkt]', listEl).forEach(btn => btn.addEventListener('click', () => {
      activeTicketId = Number(btn.dataset.admTkt);
      renderTicketList();
      renderTicketDetail();
    }));
  }

  $('#adm-tkt-filter', content).addEventListener('change', (e) => {
    statusFilter = e.target.value;
    renderTicketList();
  });

  renderTicketList();
  await renderTicketDetail();
}

init();
