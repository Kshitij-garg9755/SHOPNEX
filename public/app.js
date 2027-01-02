import { mount3DViewer, MODEL_3D_GROUPS } from '/engine3d.js?v=20261229-pbr';
import { renderQrSvg } from '/qr.js';
import { mountRealMap } from '/realmap.js?v=20270102-gpsfix';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const rootOverlay = $('#overlay-root');

const state = {
  products: [],
  catalog: new Map(),
  categories: [],
  category: '',
  query: '',
  sort: 'featured',
  filters: { maxPrice: 85000, minRating: 0, minDiscount: 0, assuredOnly: false, inStockOnly: false, instantOnly: false },
  cart: JSON.parse(localStorage.getItem('shopnex-cart') || '{}'),
  cartVariants: JSON.parse(localStorage.getItem('shopnex-cart-variants') || '{}'),
  savedForLater: JSON.parse(localStorage.getItem('shopnex-saved') || '[]'),
  wishlist: new Set(JSON.parse(localStorage.getItem('shopnex-wishlist') || '[]')),
  compare: new Set(JSON.parse(localStorage.getItem('shopnex-compare') || '[]')),
  recent: JSON.parse(localStorage.getItem('shopnex-recent') || '[]'),
  pincode: JSON.parse(localStorage.getItem('shopnex-pincode') || '{"pincode":"560001","city":"Bengaluru","etaText":"Delivery by Tomorrow"}'),
  superCoins: Number(localStorage.getItem('shopnex-coins') || 120),
  paymentConfig: { upiId: 'shopnex@ybl', merchantName: 'SHOPNEX Commerce', shippingFee: 0, freeShippingMin: 499 },
  token: localStorage.getItem('shopnex-token') || '',
  user: null,
  instantZone: { checked: false, available: true, distanceKm: null, maxKm: 2, etaMins: 12, lat: null, lng: null, hubLabel: 'SHOPNEX Dark Store', hubPincode: '452001' },
};

function applyFestivalTheme(fest) {
  const f = fest && fest.festivalId ? fest : { festivalId: 'default' };
  document.body.dataset.festival = f.festivalId || 'default';
  if (f.bannerBg) document.documentElement.style.setProperty('--fest-bg', f.bannerBg);
  if (f.accentColor) document.documentElement.style.setProperty('--fest-accent', f.accentColor);
  const ribbon = $('#festival-ribbon');
  const heroTitle = $('.hero-copy h1');
  const heroSub = $('.hero-copy p');
  const eyebrow = $('.hero-copy .eyebrow-pill');
  if (!ribbon) return;
  if (f.festivalId === 'default') {
    ribbon.hidden = true;
    ribbon.innerHTML = '';
    if (eyebrow) eyebrow.innerHTML = '<span class="live-dot"></span> INTERACTIVE 3D SHOPPING STUDIO';
    if (heroTitle) heroTitle.innerHTML = 'Spin, inspect &amp; shop in <span>3D.</span>';
    return;
  }
  ribbon.hidden = false;
  ribbon.style.background = f.bannerBg || '';
  ribbon.innerHTML = `
    <div class="festival-ribbon-left">
      <span class="festival-ribbon-emoji">${escapeHTML(f.emoji || '🎉')}</span>
      <div>
        <strong>${escapeHTML(f.title || 'Festival Mega Offer!')}</strong>
        <small>${escapeHTML(f.subtitle || '')}</small>
      </div>
    </div>
    <div class="festival-ribbon-right">
      ${f.couponCode ? `<button type="button" class="festival-code-pill" id="copy-fest-code">🎟️ Code: ${escapeHTML(f.couponCode)} (${Number(f.discountPct || 0)}% OFF) · Copy</button>` : ''}
      <a href="#deals" class="button button-lime" style="min-height:34px;padding:0 13px;font-size:11.5px">Shop Festival Deals →</a>
    </div>`;
  $('#copy-fest-code')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(f.couponCode); } catch {}
    showToast(`🎉 Coupon ${f.couponCode} copied! (${f.discountPct}% OFF at checkout)`);
  });
  if (eyebrow) eyebrow.innerHTML = `<span class="live-dot"></span> ${escapeHTML(f.badge || f.name || 'FESTIVAL SALE')}`;
  if (heroTitle) heroTitle.innerHTML = `${escapeHTML(f.title || 'Festival Sale')} <span>3D.</span>`;
  if (heroSub && f.subtitle) heroSub.textContent = f.subtitle;
}

const calcShipping = (amount, rows = []) => {
  const fee = Math.max(0, Number(state.paymentConfig?.shippingFee ?? 0));
  const min = Math.max(0, Number(state.paymentConfig?.freeShippingMin ?? 499));
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    if (amount <= 0 || fee <= 0) return 0;
    return (min > 0 && amount >= min) ? 0 : fee;
  }
  const getDc = (r) => r?.product?.delivery_charge ?? r?.delivery_charge ?? null;
  const explicit = list.filter(r => getDc(r) !== null && getDc(r) !== undefined);
  const defaults = list.filter(r => getDc(r) === null || getDc(r) === undefined);
  const explicitFee = explicit.length ? Math.max(...explicit.map(r => Math.max(0, Math.round(Number(getDc(r)) || 0)))) : 0;
  const freeUnlocked = min > 0 && amount >= min;
  const defaultFee = defaults.length && fee > 0 && !freeUnlocked ? fee : 0;
  if (!explicit.length) return defaultFee;
  if (!defaults.length) return explicitFee;
  return Math.max(explicitFee, defaultFee);
};

let toastTimer;
let productLoadTimer;
let trackPollTimer = null;
let ordersPollTimer = null;
let supportPollTimer = null;
let simRouteTimer = null;
let geoWatchId = null;
let custGeoWatchId = null;
let realMapCtrl = null;
let deferredInstallPrompt = null;
let heroViewer = null;
let modalViewer = null;
let authViewer = null;
let arStream = null;

function stopArCamera() {
  if (arStream) {
    arStream.getTracks().forEach(t => { try { t.stop(); } catch {} });
    arStream = null;
  }
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(reg => reg.update()).catch(() => {});
  });
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

const money = (amount) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(amount) || 0);
const formatDate = (value) => {
  const raw = String(value || '');
  const normalized = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  return new Date(normalized).toLocaleDateString('en-IN');
};
const escapeHTML = (value = '') => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const categoryIcons = {
  'Mobiles & Tech': '📱', Electronics: '🎧', Fashion: '👟', Beauty: '🫧',
  'Home & Living': '🪴', 'Books & Media': '📚', Sports: '🏃', Toys: '🧩', 'Medical & Pharmacy': '💊',
};
const categoryColors = {
  'Mobiles & Tech': '#e8f0ff', Electronics: '#eef0ff', Fashion: '#fff0e8',
  Beauty: '#eaf8f1', 'Home & Living': '#edf7e7', 'Books & Media': '#fff4d9', 'Medical & Pharmacy': '#e6faf3',
};
const roleNames = { customer: 'Customer', seller: 'Seller', manager: 'Manager', delivery: 'Delivery Partner', admin: 'Admin' };

const myOrdersTab = () => (state.user?.role === 'customer' ? 'orders' : 'my-orders');

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const method = String(options.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 2 : 1;
  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      response = await fetch(path, { ...options, headers });
      if (response.status >= 502 && attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 2200));
        continue;
      }
      break;
    } catch (err) {
      if (attempt < maxAttempts) {
        await new Promise(r => setTimeout(r, 2200));
        continue;
      }
      throw new Error('Server is waking up or unreachable. Please retry in a few seconds.');
    }
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) clearSession(false);
    const fallbackMsg = response.status >= 502 ? 'Server is waking up or temporarily busy. Please try again in a few seconds.' : 'Something went wrong. Try again.';
    throw new Error(payload.error || fallbackMsg);
  }
  return payload;
}

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2800);
}

function persistCart() {
  localStorage.setItem('shopnex-cart', JSON.stringify(state.cart));
  const total = Object.values(state.cart).reduce((sum, qty) => sum + Number(qty), 0);
  $('#cart-count').textContent = total;
  const mob = $('#mob-cart-count');
  if (mob) { mob.textContent = total; mob.style.display = total > 0 ? 'grid' : 'none'; }
}

function persistWishlist() {
  localStorage.setItem('shopnex-wishlist', JSON.stringify([...state.wishlist]));
  $('#wishlist-count').textContent = state.wishlist.size;
  if (state.token) {
    api('/api/wishlist/sync', { method: 'POST', body: JSON.stringify({ productIds: [...state.wishlist] }) }).catch(() => {});
  }
}

function persistCompare() {
  localStorage.setItem('shopnex-compare', JSON.stringify([...state.compare]));
  renderCompareBar();
}

function syncCoins(nextVal) {
  state.superCoins = Math.max(0, Number(nextVal) || 0);
  localStorage.setItem('shopnex-coins', String(state.superCoins));
  const el = $('#supercoin-count');
  if (el) el.textContent = state.superCoins;
}

function addCoins(delta) {
  syncCoins(state.superCoins + delta);
}

function userAvatarHTML(user, size = 44) {
  const initial = escapeHTML((user?.name || 'U').slice(0, 1).toUpperCase());
  const avatar = user?.avatar || '';
  if (avatar) {
    return `<div class="dash-avatar has-img" style="width:${size}px;height:${size}px"><img src="${escapeHTML(avatar)}" alt="${escapeHTML(user?.name || 'User')}" /></div>`;
  }
  return `<div class="dash-avatar" style="width:${size}px;height:${size}px;font-size:${Math.max(12, Math.round(size * 0.42))}px">${initial}</div>`;
}

function compressAvatarFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected image.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file.'));
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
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

function renderModel3dOptions(selected = 'box', allowedCategory = '') {
  const groups = allowedCategory === 'Medical & Pharmacy'
    ? MODEL_3D_GROUPS.filter(g => g.label === 'Medical & Pharmacy')
    : MODEL_3D_GROUPS;
  return groups.map(g => `<optgroup label="${escapeHTML(g.label)}">${g.items.map(item => `<option value="${escapeHTML(item.id)}" ${selected === item.id ? 'selected' : ''}>${escapeHTML(item.label)}</option>`).join('')}</optgroup>`).join('');
}

function syncWallet(balance) {
  const val = Math.max(0, Number(balance) || 0);
  if (state.user) state.user.walletBalance = val;
  const label = $('#wallet-balance-label');
  if (label) label.textContent = money(val);
}

function renderHeaderAccount(user) {
  const iconEl = $('#account-button .action-icon');
  const ordersBtn = $('#orders-shortcut');
  const sellerBtn = $('#seller-link');
  const walletChip = $('#wallet-chip');
  const notifBtn = $('#notif-bell-btn');
  if (walletChip) walletChip.hidden = !user;
  if (notifBtn) notifBtn.hidden = !user;
  if (user) {
    syncWallet(user.walletBalance ?? 0);
    $('#account-eyebrow').textContent = `HELLO, ${user.name.split(' ')[0].toUpperCase()}`;
    $('#account-label').textContent = roleNames[user.role] || 'My account';
    if (iconEl) {
      iconEl.innerHTML = user.avatar
        ? `<img src="${escapeHTML(user.avatar)}" alt="" class="hdr-avatar-img" />`
        : escapeHTML(user.name.slice(0, 1).toUpperCase());
    }
    if (ordersBtn) ordersBtn.innerHTML = 'My Orders <span>↗</span>';
    if (sellerBtn) sellerBtn.innerHTML = user.role === 'delivery' ? '🚚 Delivery Hub <span>↗</span>' : ['seller', 'manager', 'admin'].includes(user.role) ? 'Studio Workspace <span>↗</span>' : 'Become a Seller <span>↗</span>';
  } else {
    $('#account-eyebrow').textContent = 'HEY, THERE';
    $('#account-label').textContent = 'Login';
    if (iconEl) iconEl.textContent = '♙';
    if (ordersBtn) ordersBtn.innerHTML = 'My Orders <span>↗</span>';
    if (sellerBtn) sellerBtn.innerHTML = 'Become a Seller <span>↗</span>';
  }
}

let notifPollTimer = null;
let lastNotifId = 0;

function playNotifChime() {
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

function updateNotifBadge(unreadCount) {
  const badge = $('#notif-badge');
  if (!badge) return;
  const cnt = Number(unreadCount || 0);
  badge.hidden = cnt < 1;
  badge.textContent = cnt > 99 ? '99+' : String(cnt);
}

async function pollNotifications(silentInit = false) {
  if (!state.token || !state.user) return;
  try {
    const data = await api('/api/notifications');
    updateNotifBadge(data.unreadCount);
    const list = data.notifications || [];
    const newest = list[0];
    if (newest && newest.id > lastNotifId) {
      if (!silentInit && lastNotifId > 0 && !newest.is_read) {
        playNotifChime();
        showToast(`${newest.title} — ${newest.message}`);
        if (typeof Notification === 'function' && Notification.permission === 'granted') {
          try { new Notification(newest.title, { body: newest.message, icon: '/icon-192.png?v=20261219-logo3' }); } catch {}
        }
      }
      lastNotifId = newest.id;
    }
  } catch {}
}

function startNotifPolling() {
  if (notifPollTimer) { clearInterval(notifPollTimer); notifPollTimer = null; }
  lastNotifId = 0;
  if (!state.token || !state.user) return;
  pollNotifications(true);
  notifPollTimer = setInterval(() => pollNotifications(false), 6000);
}

function stopNotifPolling() {
  if (notifPollTimer) { clearInterval(notifPollTimer); notifPollTimer = null; }
  lastNotifId = 0;
  updateNotifBadge(0);
}

async function openNotificationsModal() {
  if (!state.user) return openAuth('login');
  showOverlay(`
    <section class="modal" role="dialog" aria-modal="true" aria-label="Notifications">
      <div class="modal-head">
        <div><div class="modal-kicker">LIVE ALERTS &amp; UPDATES</div><h2>Notifications</h2></div>
        <button class="close-button" aria-label="Close">×</button>
      </div>
      <div class="modal-body" id="notif-modal-body"><div class="dash-empty">Loading notifications...</div></div>
    </section>
  `, true);
  try {
    const data = await api('/api/notifications');
    updateNotifBadge(data.unreadCount);
    const list = data.notifications || [];
    const body = $('#notif-modal-body');
    if (!body) return;
    const permGranted = typeof Notification === 'function' && Notification.permission === 'granted';
    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px">
        <span style="font-size:11.5px;color:var(--muted)"><strong>${data.unreadCount}</strong> unread alerts</span>
        <div style="display:flex;gap:7px;flex-wrap:wrap">
          ${typeof Notification === 'function' && !permGranted ? '<button type="button" class="button button-blue" id="notif-enable-push" style="min-height:32px;padding:0 11px;font-size:11px">🔔 Enable Phone/Browser Alerts</button>' : ''}
          ${list.length ? '<button type="button" class="button button-outline" id="notif-read-all" style="min-height:32px;padding:0 11px;font-size:11px">✓ Mark All Read</button>' : ''}
        </div>
      </div>
      <div class="notif-list">
        ${list.length ? list.map(n => `
          <button type="button" class="notif-item ${n.is_read ? '' : 'unread'}" data-notif-id="${n.id}" data-notif-tab="${escapeHTML(n.link_tab || 'orders')}">
            <strong>${escapeHTML(n.title)}</strong>
            <p>${escapeHTML(n.message)}</p>
            <small>${formatDate(n.created_at)} · ${n.is_read ? 'Read' : 'New'}</small>
          </button>`).join('') : '<div class="dash-empty">No notifications yet. Order &amp; delivery updates will appear here!</div>'}
      </div>
    `;
    $('#notif-enable-push', body)?.addEventListener('click', async () => {
      try {
        const res = await Notification.requestPermission();
        showToast(res === 'granted' ? '🔔 Browser/Phone alerts enabled!' : 'Permission denied in browser settings.');
        openNotificationsModal();
      } catch {}
    });
    $('#notif-read-all', body)?.addEventListener('click', async () => {
      await api('/api/notifications/read-all', { method: 'POST' });
      updateNotifBadge(0);
      openNotificationsModal();
    });
    $$('[data-notif-id]', body).forEach(btn => btn.addEventListener('click', async () => {
      try { await api(`/api/notifications/${btn.dataset.notifId}/read`, { method: 'PATCH' }); } catch {}
      pollNotifications(true);
      const tab = btn.dataset.notifTab || 'orders';
      if (tab === 'orders' && state.user?.role === 'customer') openDashboard('orders');
      else openDashboard(tab);
    }));
  } catch (err) {
    const body = $('#notif-modal-body');
    if (body) body.innerHTML = `<div class="dash-empty">${escapeHTML(err.message)}</div>`;
  }
}

function setSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem('shopnex-token', token);
  if (user && typeof user.superCoins === 'number') syncCoins(user.superCoins);
  renderHeaderAccount(user);
  startNotifPolling();
  renderReferSection();
  if (user?.role === 'delivery' && navigator.geolocation) {
    let lastHbSent = 0;
    const pushHb = (pos) => {
      if (Date.now() - lastHbSent < 12000) return;
      lastHbSent = Date.now();
      api('/api/delivery/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: 'Rider Online (Live GPS)' }),
      }).catch(() => {});
    };
    navigator.geolocation.getCurrentPosition(pushHb, () => {}, { enableHighAccuracy: true, timeout: 8000 });
    if (geoWatchId === null) {
      geoWatchId = navigator.geolocation.watchPosition(pushHb, () => {}, { enableHighAccuracy: true, maximumAge: 10000 });
    }
  }
}

function clearSession(callApi = true) {
  if (callApi && state.token) fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${state.token}` } }).catch(() => {});
  state.token = '';
  state.user = null;
  localStorage.removeItem('shopnex-token');
  stopNotifPolling();
  renderHeaderAccount(null);
  renderReferSection();
}

async function renderReferSection() {
  const panel = $('#refer-panel');
  if (!panel) return;
  const pendingRef = localStorage.getItem('shopnex-ref') || '';
  if (!state.user) {
    panel.innerHTML = `
      <div class="refer-copy">
        <span class="kicker">🎁 REFER &amp; EARN 20% OFF</span>
        <h2>Dost ko invite karein, <em>20% OFF Coupon</em> payein!</h2>
        <p>Apne friend ko SHOPNEX refer karein — jab wo aapke link se <strong>naya account create karega</strong>, tabhi aapko <strong>20% OFF Coupon</strong> (up to ₹2,000) milega.${pendingRef ? ` <br/><strong style="color:#b45309">Referral code ${escapeHTML(pendingRef)} detected — naya account banayein!</strong>` : ''}</p>
      </div>
      <div class="refer-box" style="align-items:flex-end">
        <button type="button" class="button button-lime" id="refer-login-btn">${pendingRef ? 'Create New Account Now →' : 'Login to Get Your Referral Link →'}</button>
      </div>`;
    $('#refer-login-btn')?.addEventListener('click', () => openAuth(pendingRef ? 'register' : 'login'));
    return;
  }
  try {
    const data = await api('/api/referrals/me');
    const shareUrl = `${location.origin}/?ref=${encodeURIComponent(data.referralCode)}`;
    const avail = data.availableCoupons || [];
    panel.innerHTML = `
      <div class="refer-copy">
        <span class="kicker">🎁 REFER &amp; EARN 20% OFF</span>
        <h2>Share karein &amp; <em>20% OFF</em> kamayein!</h2>
        <p>Rule: Jab aapka dost aapke link se <strong>naya account create karega</strong>, tab aapko turant ek <strong>20% OFF</strong> single-use coupon milega.</p>
        ${avail.length ? `
          <div class="refer-coupons-list">
            ${avail.map(c => `<button type="button" class="refer-coupon-chip" data-copy-refc="${escapeHTML(c.couponCode)}">🎟️ ${escapeHTML(c.couponCode)} (20% OFF · ${escapeHTML(c.friendName)}) · Copy</button>`).join('')}
          </div>` : '<div style="font-size:11px;color:#4d7c0f;margin-top:6px;font-weight:700">Abhi koi unused referral coupon nahi hai — doston ko invite karein!</div>'}
      </div>
      <div class="refer-box">
        <div style="font-size:11px;font-weight:800;color:#14532d">YOUR REFERRAL CODE: <code>${escapeHTML(data.referralCode)}</code></div>
        <div class="refer-link-row">
          <code>${escapeHTML(shareUrl)}</code>
          <button type="button" class="button button-blue" id="copy-refer-link" style="min-height:34px;padding:0 12px;font-size:11.5px">📋 Copy</button>
          <a class="button button-lime" href="https://wa.me/?text=${encodeURIComponent(`SHOPNEX par 3D shopping try karo! Mere link se naya account banao: ${shareUrl}`)}" target="_blank" rel="noopener" style="min-height:34px;padding:0 12px;font-size:11.5px">💬 WhatsApp</a>
        </div>
      </div>`;
    $('#copy-refer-link')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(shareUrl); } catch {}
      showToast('🎁 Referral link copied! Dost ke naya account banane par aapko 20% OFF milega.');
    });
    $$('[data-copy-refc]', panel).forEach(b => b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(b.dataset.copyRefc); } catch {}
      showToast(`🎟️ Referral Coupon ${b.dataset.copyRefc} copied! Checkout par apply karein.`);
    }));
  } catch {
    panel.innerHTML = '';
  }
}

function renderPincodeHeader() {
  $('#header-pincode-label').textContent = `${state.pincode.pincode} · ${state.pincode.city.split('/')[0].trim()}`;
}

function startCountdown() {
  const el = $('#countdown-timer');
  if (!el) return;
  let remaining = 4 * 3600 + 29 * 60 + 45;
  setInterval(() => {
    remaining = remaining > 0 ? remaining - 1 : 4 * 3600 + 29 * 60 + 59;
    const h = String(Math.floor(remaining / 3600)).padStart(2, '0');
    const m = String(Math.floor((remaining % 3600) / 60)).padStart(2, '0');
    const s = String(remaining % 60).padStart(2, '0');
    el.textContent = `${h}h : ${m}m : ${s}s`;
  }, 1000);
}

function initHero3D() {
  const canvasWrap = $('#hero-3d-canvas');
  if (!canvasWrap) return;
  let exploded = false;
  let wire = false;
  heroViewer = mount3DViewer(canvasWrap, { modelType: 'headphones', primaryColor: '#2874f0', autoRotate: true, initialZoom: 3.9 });

  $$('#hero-3d-switcher button').forEach(btn => {
    btn.addEventListener('click', () => {
      $$('#hero-3d-switcher button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      if (heroViewer) heroViewer.destroy();
      exploded = false; wire = false;
      $('#hero-3d-explode').classList.remove('active');
      $('#hero-3d-wire').classList.remove('active');
      $('#hero-3d-name').textContent = btn.dataset.heroTitle;
      heroViewer = mount3DViewer(canvasWrap, {
        modelType: btn.dataset.heroModel,
        primaryColor: btn.dataset.heroColor,
        autoRotate: true,
        initialZoom: 3.9,
      });
    });
  });

  $('#hero-3d-explode')?.addEventListener('click', () => {
    exploded = !exploded;
    $('#hero-3d-explode').classList.toggle('active', exploded);
    heroViewer?.setExploded(exploded);
  });
  $('#hero-3d-wire')?.addEventListener('click', () => {
    wire = !wire;
    $('#hero-3d-wire').classList.toggle('active', wire);
    heroViewer?.setWireframe(wire);
  });
}

async function init() {
  const splash = $('#app-opening-splash');
  const hideSplash = () => splash?.classList.add('hide');
  setTimeout(hideSplash, 900);
  persistCart();
  persistWishlist();
  renderPincodeHeader();
  const urlRef = new URLSearchParams(location.search).get('ref');
  if (urlRef && /^[A-Za-z0-9_-]{3,40}$/.test(urlRef.trim())) {
    localStorage.setItem('shopnex-ref', urlRef.trim().toUpperCase());
  }
  renderReferSection();
  $('#supercoin-count').textContent = state.superCoins;
  startCountdown();
  initHero3D();
  api('/api/payment-config').then(cfg => { state.paymentConfig = cfg; if (cfg?.festival) applyFestivalTheme(cfg.festival); }).catch(() => {});

  const savedToken = state.token;
  if (savedToken) {
    try { const result = await api('/api/auth/me'); setSession(savedToken, result.user); }
    catch { clearSession(false); }
  }

  await loadProducts();
  setTimeout(hideSplash, 380);
  renderCompareBar();
  renderRecentStrip();
  bindStaticEvents();
}

async function loadProducts() {
  const params = new URLSearchParams();
  if (state.query) params.set('q', state.query);
  if (state.category) params.set('category', state.category);
  try {
    const result = await api(`/api/products?${params}`);
    state.products = result.products;
    state.categories = result.categories;
    for (const product of result.products) state.catalog.set(product.id, product);
    renderNavigation();
    renderCategories();
    renderFilterCategories();
    renderInstantStrip();
    renderMedicalStrip();
    renderFlashDeals();
    renderProducts();
  } catch (error) {
    $('#product-grid').innerHTML = `<div class="empty-state">${escapeHTML(error.message)} <button id="catalog-retry-btn">Retry →</button></div>`;
    $('#catalog-retry-btn')?.addEventListener('click', loadProducts);
  }
}

function renderNavigation() {
  const entries = ['All finds', ...state.categories];
  $('#nav-categories').innerHTML = entries.map(name => {
    const value = name === 'All finds' ? '' : name;
    return `<button class="${state.category === value && !state.filters.instantOnly ? 'active' : ''}" data-category="${escapeHTML(value)}">${escapeHTML(name)}</button>`;
  }).join('') + `<button class="${state.filters.instantOnly ? 'active' : ''}" id="nav-instant-btn" style="color:#b45309;font-weight:800">⚡ 15-Min Instant</button>`;
  $$('#nav-categories button[data-category]').forEach(button => button.addEventListener('click', () => {
    state.filters.instantOnly = false;
    const cb = $('#filter-instant');
    if (cb) cb.checked = false;
    selectCategory(button.dataset.category);
  }));
  $('#nav-instant-btn')?.addEventListener('click', () => {
    const next = !state.filters.instantOnly;
    state.filters.instantOnly = next;
    if (next) state.category = '';
    const cb = $('#filter-instant');
    if (cb) cb.checked = next;
    if (next) {
      const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
    } else {
      renderNavigation();
      renderProducts();
    }
    $('#deals')?.scrollIntoView({ behavior: 'smooth' });
  });
}

function renderCategories() {
  const list = state.categories.length ? state.categories : ['Mobiles & Tech', 'Electronics', 'Fashion', 'Beauty', 'Home & Living', 'Medical & Pharmacy'];
  $('#category-tiles').innerHTML = list.slice(0, 6).map((name, index) => {
    const count = [...state.catalog.values()].filter(product => product.category === name).length;
    return `<button class="category-tile" style="--tile-bg:${categoryColors[name] || ['#eef0ff','#fff0e8','#edf8ef','#fff3dc'][index % 4]}" data-category="${escapeHTML(name)}">
      <span><strong>${escapeHTML(name)}</strong><small>${count ? `${count} 3D items` : 'Explore'}</small></span><span class="tile-arrow">↗</span><span class="tile-emoji" aria-hidden="true">${categoryIcons[name] || '✳'}</span>
    </button>`;
  }).join('');
  $$('#category-tiles .category-tile').forEach(button => button.addEventListener('click', () => {
    selectCategory(button.dataset.category);
    $('#deals').scrollIntoView({ behavior: 'smooth' });
  }));
}

function renderFilterCategories() {
  const el = $('#filter-categories');
  if (!el) return;
  const entries = [['', 'All Categories'], ...state.categories.map(c => [c, c])];
  el.innerHTML = entries.map(([val, label]) => `
    <button class="filter-cat-btn ${state.category === val ? 'active' : ''}" data-fcat="${escapeHTML(val)}">
      <span>${escapeHTML(label)}</span><span>→</span>
    </button>`).join('');
  $$('[data-fcat]', el).forEach(btn => btn.addEventListener('click', () => selectCategory(btn.dataset.fcat)));
}

function renderFlashDeals() {
  const rail = $('#flash-rail');
  if (!rail) return;
  const deals = [...state.catalog.values()]
    .map(p => ({ ...p, off: p.mrp > 0 ? Math.round((1 - p.price / p.mrp) * 100) : 0 }))
    .sort((a, b) => b.off - a.off)
    .slice(0, 4);
  rail.innerHTML = deals.map(p => `
    <button class="flash-card" data-flash-view="${p.id}">
      <img src="${escapeHTML(p.image)}" alt="${escapeHTML(p.title)}" />
      <div class="flash-card-body">
        <strong>${escapeHTML(p.title)}</strong>
        <div class="flash-card-price"><b>${money(p.price)}</b><span>${p.off}% off</span></div>
        <span class="flash-card-tag">✦ 3D Ready · ${escapeHTML(p.badge || 'DEAL')}</span>
      </div>
    </button>`).join('');
  $$('[data-flash-view]', rail).forEach(btn => btn.addEventListener('click', () => openProduct(Number(btn.dataset.flashView))));
}

async function checkInstantZone({ lat = null, lng = null, pincode = '' } = {}) {
  try {
    const params = new URLSearchParams();
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      params.set('lat', String(lat));
      params.set('lng', String(lng));
    } else if (pincode) {
      params.set('pincode', pincode);
    }
    const res = await api(`/api/instant-check?${params.toString()}`);
    state.instantZone = {
      checked: true,
      available: Boolean(res.available),
      distanceKm: res.distanceKm,
      maxKm: Number(res.maxKm || 2),
      etaMins: res.etaMins || 12,
      lat: Number.isFinite(lat) ? lat : state.instantZone.lat,
      lng: Number.isFinite(lng) ? lng : state.instantZone.lng,
      hubLabel: res.hubLabel || 'SHOPNEX Dark Store',
      hubPincode: res.hubPincode || '452001',
    };
    const etaBadge = $('#instant-eta-badge');
    const zoneText = $('#instant-zone-text');
    const banner = $('#instant-zone-banner');
    if (etaBadge) etaBadge.textContent = res.available ? `${state.instantZone.etaMins} mins` : 'Unavailable (>2 km)';
    if (zoneText) {
      zoneText.textContent = res.distanceKm !== null
        ? `${res.hubLabel} · ${res.distanceKm} km away (Max ${state.instantZone.maxKm} km)`
        : `Blinkit-style ${state.instantZone.maxKm} km Dark-Store Zone · ${res.hubLabel} (PIN ${res.hubPincode})`;
    }
    if (banner) {
      banner.hidden = false;
      banner.className = `instant-zone-banner ${res.available ? 'ok' : 'blocked'}`;
      banner.innerHTML = res.available
        ? `<span>✓ <strong>Instant Delivery Active!</strong> ${res.distanceKm !== null ? `You are <strong>${res.distanceKm} km</strong> from ${escapeHTML(res.hubLabel)} (within ${state.instantZone.maxKm} km limit).` : `Delivering within ${state.instantZone.maxKm} km of ${escapeHTML(res.hubLabel)}.`}</span><span>⚡ ETA ~${state.instantZone.etaMins} mins</span>`
        : `<span>⚠️ <strong>Outside ${state.instantZone.maxKm} km Instant Limit:</strong> Your location is <strong>${res.distanceKm} km</strong> from ${escapeHTML(res.hubLabel)}. Instant Delivery sirf ${state.instantZone.maxKm} km ke andar available hai.</span>`;
    }
    renderInstantStrip();
    return state.instantZone;
  } catch {
    return state.instantZone;
  }
}

function renderInstantStrip() {
  const rail = $('#instant-rail');
  if (!rail) return;
  const items = [...state.catalog.values()]
    .filter(p => p.is_instant && p.category !== 'Medical & Pharmacy')
    .sort((a, b) => (a.instant_mins || 15) - (b.instant_mins || 15))
    .slice(0, 4);
  if (!items.length) {
    rail.innerHTML = '<div style="font-size:12px;color:#065f46;padding:12px">Add Instant Delivery products in Admin/Seller Studio to show here.</div>';
    return;
  }
  const zoneBlocked = state.instantZone.checked && !state.instantZone.available;
  rail.innerHTML = items.map(p => {
    const qty = Number(state.cart[p.id] || 0);
    const eta = state.instantZone.checked && state.instantZone.available ? state.instantZone.etaMins : Number(p.instant_mins || 15);
    return `<article class="blinkit-card">
      <div class="blinkit-card-media" data-inst-view="${p.id}">
        <img src="${escapeHTML(p.image)}" alt="${escapeHTML(p.title)}" referrerpolicy="no-referrer" />
        <span class="blinkit-eta-tag">⚡ ${eta} MINS</span>
      </div>
      <div class="blinkit-card-title" data-inst-view="${p.id}">${escapeHTML(p.title)}</div>
      <div class="blinkit-card-foot">
        <div class="blinkit-price-col">
          <b>${money(p.price)}</b>
          ${p.mrp > p.price ? `<del>${money(p.mrp)}</del>` : ''}
        </div>
        ${zoneBlocked
          ? '<button type="button" class="blinkit-add-btn" disabled title="Outside 2 km Instant Zone">Out of 2km</button>'
          : (qty > 0
            ? `<div class="blinkit-qty-ctrl"><button type="button" data-inst-dec="${p.id}">−</button><span>${qty}</span><button type="button" data-inst-inc="${p.id}">+</button></div>`
            : `<button type="button" class="blinkit-add-btn" data-inst-add="${p.id}" ${p.stock < 1 ? 'disabled' : ''}>${p.stock < 1 ? 'OUT' : 'ADD'}</button>`)}
      </div>
    </article>`;
  }).join('');
  $$('[data-inst-view]', rail).forEach(el => el.addEventListener('click', () => openProduct(Number(el.dataset.instView))));
  $$('[data-inst-add]', rail).forEach(btn => btn.addEventListener('click', () => { addToCart(Number(btn.dataset.instAdd)); renderInstantStrip(); }));
  $$('[data-inst-inc]', rail).forEach(btn => btn.addEventListener('click', () => { addToCart(Number(btn.dataset.instInc)); renderInstantStrip(); }));
  $$('[data-inst-dec]', rail).forEach(btn => btn.addEventListener('click', () => {
    const id = Number(btn.dataset.instDec);
    const next = Number(state.cart[id] || 0) - 1;
    if (next <= 0) delete state.cart[id]; else state.cart[id] = next;
    persistCart();
    renderInstantStrip();
  }));
}

function renderMedicalStrip() {
  const rail = $('#medical-rail');
  if (!rail) return;
  const items = [...state.catalog.values()]
    .filter(p => p.category === 'Medical & Pharmacy')
    .slice(0, 4);
  if (!items.length) {
    rail.innerHTML = '<div style="font-size:12px;color:#1e3a8a;padding:12px">Add Medical & Pharmacy products in Admin/Seller Studio to show here.</div>';
    return;
  }
  rail.innerHTML = items.map(p => `
    <button class="flash-card" data-med-view="${p.id}">
      <img src="${escapeHTML(p.image)}" alt="${escapeHTML(p.title)}" referrerpolicy="no-referrer" />
      <div class="flash-card-body">
        <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:3px">
          ${p.requires_rx ? '<span class="rx-pill">℞ Rx</span>' : '<span class="instant-pill" style="background:#dbeafe;color:#1e40af;border-color:#93c5fd">💊 OTC</span>'}
        </div>
        <strong>${escapeHTML(p.title)}</strong>
        <div class="flash-card-price"><b>${money(p.price)}</b><span>${p.mrp > p.price ? `${Math.round((1 - p.price / p.mrp) * 100)}% off` : 'PHARMACY'}</span></div>
        <span class="flash-card-tag">💊 Medical · 3D Ready</span>
      </div>
    </button>`).join('');
  $$('[data-med-view]', rail).forEach(btn => btn.addEventListener('click', () => openProduct(Number(btn.dataset.medView))));
}

function visibleProducts() {
  let list = [...state.products].filter(p => {
    const off = p.mrp > 0 ? Math.round((1 - p.price / p.mrp) * 100) : 0;
    if (p.price > state.filters.maxPrice) return false;
    if (p.rating < state.filters.minRating) return false;
    if (off < state.filters.minDiscount) return false;
    if (state.filters.assuredOnly && !p.assured) return false;
    if (state.filters.inStockOnly && p.stock <= 0) return false;
    if (state.filters.instantOnly && (!p.is_instant || p.category === 'Medical & Pharmacy')) return false;
    return true;
  });
  if (state.sort === 'price-low') list.sort((a, b) => a.price - b.price);
  if (state.sort === 'price-high') list.sort((a, b) => b.price - a.price);
  if (state.sort === 'rating') list.sort((a, b) => b.rating - a.rating);
  if (state.sort === 'discount') list.sort((a, b) => (1 - b.price / b.mrp) - (1 - a.price / a.mrp));
  return list;
}

function renderActiveChips() {
  const chips = [];
  if (state.category) chips.push({ label: `Category: ${state.category}`, clear: () => selectCategory('') });
  if (state.query) chips.push({ label: `Search: "${state.query}"`, clear: () => { state.query = ''; $('#search-input').value = ''; loadProducts(); } });
  if (state.filters.maxPrice < 85000) chips.push({ label: `Under ${money(state.filters.maxPrice)}`, clear: () => { state.filters.maxPrice = 85000; $('#filter-price-range').value = 85000; $('#filter-price-value').textContent = 'Any price'; renderProducts(); } });
  if (state.filters.minRating > 0) chips.push({ label: `${state.filters.minRating}★ & above`, clear: () => { state.filters.minRating = 0; $$('input[name="rating-filter"]')[0].checked = true; renderProducts(); } });
  if (state.filters.minDiscount > 0) chips.push({ label: `${state.filters.minDiscount}%+ off`, clear: () => { state.filters.minDiscount = 0; $$('input[name="discount-filter"]')[0].checked = true; renderProducts(); } });
  if (state.filters.assuredOnly) chips.push({ label: 's-Assured', clear: () => { state.filters.assuredOnly = false; $('#filter-assured').checked = false; renderProducts(); } });
  if (state.filters.inStockOnly) chips.push({ label: 'In Stock', clear: () => { state.filters.inStockOnly = false; $('#filter-instock').checked = false; renderProducts(); } });
  if (state.filters.instantOnly) chips.push({ label: '⚡ 15-Min Instant', clear: () => { state.filters.instantOnly = false; const cb = $('#filter-instant'); if (cb) cb.checked = false; renderNavigation(); renderProducts(); } });

  const container = $('#active-chips');
  container.innerHTML = chips.map((c, idx) => `<button class="active-chip" data-chip-idx="${idx}">${escapeHTML(c.label)} ✕</button>`).join('');
  $$('[data-chip-idx]', container).forEach(btn => btn.addEventListener('click', () => chips[Number(btn.dataset.chipIdx)].clear()));
}

function productCard(product) {
  const off = product.mrp > 0 ? Math.round((1 - product.price / product.mrp) * 100) : 0;
  const comparing = state.compare.has(product.id);
  return `<article class="product-card" data-tilt-card>
    <div class="product-image-wrap" data-view-product="${product.id}">
      <img src="${escapeHTML(product.image)}" alt="${escapeHTML(product.title)}" referrerpolicy="no-referrer" loading="lazy" />
      ${product.is_instant ? `<span class="card-instant-pill">⚡ ${Number(product.instant_mins || 15)} MIN</span>` : (product.badge ? `<span class="product-badge">${escapeHTML(product.badge)}</span>` : '')}
      <span class="card-3d-pill" data-view-3d="${product.id}">◈ 3D VIEW</span>
    </div>
    <button class="wish-button ${state.wishlist.has(product.id) ? 'active' : ''}" data-wish="${product.id}" aria-label="${state.wishlist.has(product.id) ? 'Remove from' : 'Add to'} wishlist">${state.wishlist.has(product.id) ? '♥' : '♡'}</button>
    <div class="product-info">
      <div class="product-top-meta">
        <span class="product-category">${escapeHTML(product.brand || product.category)}</span>
        <div style="display:flex;gap:4px;align-items:center">
          ${product.requires_rx ? '<span class="rx-pill">℞ Rx</span>' : ''}
          ${product.assured ? '<span class="assured-mini">s-Assured</span>' : ''}
        </div>
      </div>
      <h3 data-view-product="${product.id}" title="${escapeHTML(product.title)}">${escapeHTML(product.title)}</h3>
      <div class="product-rating"><span>★ ${Number(product.rating).toFixed(1)}</span> (${Number(product.reviews).toLocaleString('en-IN')})</div>
      <div class="product-price-row">
        <strong class="product-price">${money(product.price)}</strong>
        <del class="product-mrp">${money(product.mrp)}</del>
        <span class="product-off">${off}% off</span>
      </div>
      <div class="product-card-actions">
        <button class="card-add" data-add="${product.id}" ${product.stock < 1 ? 'disabled' : ''}>${product.stock < 1 ? 'SOLD OUT' : '＋ Add to Cart'}</button>
        <button class="card-compare ${comparing ? 'active' : ''}" data-compare="${product.id}" title="Compare product">${comparing ? '✓ Compared' : '⇄ Compare'}</button>
      </div>
    </div>
  </article>`;
}

function attachCardTilt() {
  if (!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;
  $$('[data-tilt-card]').forEach(card => {
    card.addEventListener('mousemove', (e) => {
      const rect = card.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width - 0.5;
      const y = (e.clientY - rect.top) / rect.height - 0.5;
      card.style.transform = `perspective(900px) rotateX(${(-y * 7).toFixed(2)}deg) rotateY(${(x * 8).toFixed(2)}deg) translateY(-4px)`;
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = '';
    });
  });
}

function renderProducts() {
  renderActiveChips();
  const products = visibleProducts();
  const heading = state.category
    ? `${escapeHTML(state.category)} <em>picks (${products.length}).</em>`
    : state.query
      ? `Results for <em>“${escapeHTML(state.query)}” (${products.length}).</em>`
      : `All verified <em>products (${products.length}).</em>`;
  $('#products-title').innerHTML = heading;
  $('#product-grid').innerHTML = products.length
    ? products.map(productCard).join('')
    : `<div class="empty-state">No products match your filters. <button id="empty-reset">Reset all filters →</button></div>`;

  $$('[data-add]').forEach(button => button.addEventListener('click', () => addToCart(Number(button.dataset.add))));
  $$('[data-wish]').forEach(button => button.addEventListener('click', () => toggleWish(Number(button.dataset.wish))));
  $$('[data-compare]').forEach(button => button.addEventListener('click', () => toggleCompare(Number(button.dataset.compare))));
  $$('[data-view-product]').forEach(element => element.addEventListener('click', () => openProduct(Number(element.dataset.viewProduct))));
  $$('[data-view-3d]').forEach(el => el.addEventListener('click', (e) => { e.stopPropagation(); openProduct(Number(el.dataset.view3d), '3d'); }));
  $('#empty-reset')?.addEventListener('click', resetFilters);
  attachCardTilt();
}

function selectCategory(category) {
  state.category = category || '';
  state.filters.instantOnly = false;
  const finst = $('#filter-instant');
  if (finst) finst.checked = false;
  if (!state.category) state.query = '';
  $('#search-input').value = state.query;
  const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
}

function resetFilters() {
  state.category = '';
  state.query = '';
  state.filters = { maxPrice: 85000, minRating: 0, minDiscount: 0, assuredOnly: false, inStockOnly: false, instantOnly: false };
  $('#search-input').value = '';
  $('#filter-price-range').value = 85000;
  $('#filter-price-value').textContent = 'Any price';
  $$('input[name="rating-filter"]')[0].checked = true;
  $$('input[name="discount-filter"]')[0].checked = true;
  $('#filter-assured').checked = false;
  $('#filter-instock').checked = false;
  const finst = $('#filter-instant');
  if (finst) finst.checked = false;
  const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
}

function addToCart(id, silent = false) {
  const product = state.catalog.get(id);
  if (!product || product.stock < 1) return showToast('This product is out of stock.');
  const current = Number(state.cart[id] || 0);
  if (current >= product.stock) return showToast(`Only ${product.stock} left in stock.`);
  state.cart[id] = current + 1;
  persistCart();
  if (!silent) showToast('Added to Cart 🛒');
}

function toggleWish(id) {
  if (state.wishlist.has(id)) { state.wishlist.delete(id); showToast('Removed from Wishlist.'); }
  else { state.wishlist.add(id); showToast('Saved to Wishlist ♡'); }
  persistWishlist();
  renderProducts();
}

function toggleCompare(id) {
  if (state.compare.has(id)) {
    state.compare.delete(id);
  } else {
    if (state.compare.size >= 3) return showToast('You can compare up to 3 products at once.');
    state.compare.add(id);
  }
  persistCompare();
  renderProducts();
}

function renderCompareBar() {
  const bar = $('#compare-bar');
  if (!bar) return;
  const items = [...state.compare].map(id => state.catalog.get(id)).filter(Boolean);
  if (!items.length) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  bar.innerHTML = `
    <strong style="font-size:11px">Compare (${items.length}/3):</strong>
    <div class="compare-items-mini">
      ${items.map(p => `<div class="compare-pill"><img src="${escapeHTML(p.image)}" alt="" /><span>${escapeHTML(p.title.slice(0, 18))}</span><button data-cmp-rm="${p.id}" aria-label="Remove">×</button></div>`).join('')}
    </div>
    <button class="button button-lime" id="open-compare-modal" style="min-height:34px;padding:0 13px;font-size:11px" ${items.length < 2 ? 'disabled' : ''}>Compare Now →</button>
    <button class="button button-hero-login" id="clear-compare" style="min-height:34px;padding:0 10px;font-size:11px">Clear</button>
  `;
  $$('[data-cmp-rm]', bar).forEach(btn => btn.addEventListener('click', () => { state.compare.delete(Number(btn.dataset.cmpRm)); persistCompare(); renderProducts(); }));
  $('#clear-compare', bar)?.addEventListener('click', () => { state.compare.clear(); persistCompare(); renderProducts(); });
  $('#open-compare-modal', bar)?.addEventListener('click', () => openCompareModal(items));
}

function openCompareModal(items) {
  showOverlay(`
    <section class="modal wide" role="dialog" aria-modal="true" aria-label="Compare products">
      <div class="modal-head">
        <div><div class="modal-kicker">FLIPKART-STYLE COMPARISON</div><h2>Side-by-side Spec Check</h2></div>
        <button class="close-button" aria-label="Close">×</button>
      </div>
      <div class="modal-body" style="overflow-x:auto">
        <table class="compare-table">
          <tr>
            <th>Product</th>
            ${items.map(p => `<td><img src="${escapeHTML(p.image)}" style="width:84px;height:84px;object-fit:cover;border-radius:8px;display:block;margin-bottom:8px" /><strong>${escapeHTML(p.title)}</strong></td>`).join('')}
          </tr>
          <tr><th>Price</th>${items.map(p => `<td><strong style="font-size:16px">${money(p.price)}</strong> <del style="color:#999">${money(p.mrp)}</del></td>`).join('')}</tr>
          <tr><th>Rating</th>${items.map(p => `<td><span class="review-pill">★ ${p.rating.toFixed(1)}</span> (${p.reviews})</td>`).join('')}</tr>
          <tr><th>Brand</th>${items.map(p => `<td>${escapeHTML(p.brand || 'SHOPNEX')}</td>`).join('')}</tr>
          <tr><th>s-Assured</th>${items.map(p => `<td>${p.assured ? '✅ Yes (Quality Checked)' : 'Standard'}</td>`).join('')}</tr>
          <tr><th>Highlights</th>${items.map(p => `<td><ul style="margin:0;padding-left:15px">${(p.highlights || []).slice(0, 3).map(h => `<li>${escapeHTML(h)}</li>`).join('')}</ul></td>`).join('')}</tr>
          <tr><th>Action</th>${items.map(p => `<td><button class="button button-amber" data-cmp-add="${p.id}" style="min-height:36px;width:100%">Add to Cart</button></td>`).join('')}</tr>
        </table>
      </div>
    </section>
  `, true);
  $$('[data-cmp-add]').forEach(btn => btn.addEventListener('click', () => { addToCart(Number(btn.dataset.cmpAdd)); }));
}

function recordRecent(productId) {
  state.recent = [productId, ...state.recent.filter(id => id !== productId)].slice(0, 4);
  localStorage.setItem('shopnex-recent', JSON.stringify(state.recent));
  renderRecentStrip();
}

function renderRecentStrip() {
  const sec = $('#recent-section');
  const rail = $('#recent-rail');
  if (!sec || !rail) return;
  const items = state.recent.map(id => state.catalog.get(id)).filter(Boolean);
  if (!items.length) { sec.hidden = true; return; }
  sec.hidden = false;
  rail.innerHTML = items.map(p => `
    <button class="flash-card" data-recent-view="${p.id}">
      <img src="${escapeHTML(p.image)}" alt="${escapeHTML(p.title)}" />
      <div class="flash-card-body">
        <strong>${escapeHTML(p.title)}</strong>
        <div class="flash-card-price"><b>${money(p.price)}</b><span>★ ${Number(p.rating).toFixed(1)}</span></div>
        <span class="flash-card-tag">View in 3D →</span>
      </div>
    </button>`).join('');
  $$('[data-recent-view]', rail).forEach(btn => btn.addEventListener('click', () => openProduct(Number(btn.dataset.recentView))));
}

function showOverlay(html, centered = false) {
  closeOverlay(false);
  rootOverlay.innerHTML = `<div class="overlay ${centered ? 'centered' : ''}">${html}</div>`;
  const overlay = $('.overlay', rootOverlay);
  overlay.addEventListener('click', event => { if (event.target === overlay) closeOverlay(); });
  $('.close-button', overlay)?.addEventListener('click', () => closeOverlay());
}

function closeOverlay(clearHtml = true) {
  if (trackPollTimer) { clearInterval(trackPollTimer); trackPollTimer = null; }
  if (ordersPollTimer) { clearInterval(ordersPollTimer); ordersPollTimer = null; }
  if (supportPollTimer) { clearInterval(supportPollTimer); supportPollTimer = null; }
  if (simRouteTimer) { clearInterval(simRouteTimer); simRouteTimer = null; }
  if (geoWatchId !== null && navigator.geolocation) { navigator.geolocation.clearWatch(geoWatchId); geoWatchId = null; }
  if (custGeoWatchId !== null && navigator.geolocation) { navigator.geolocation.clearWatch(custGeoWatchId); custGeoWatchId = null; }
  if (realMapCtrl) { realMapCtrl.destroy(); realMapCtrl = null; }
  stopArCamera();
  if (modalViewer) { modalViewer.destroy(); modalViewer = null; }
  if (authViewer) { authViewer.destroy(); authViewer = null; }
  if (clearHtml) rootOverlay.innerHTML = '';
}

function openPincodeModal() {
  showOverlay(`
    <section class="modal" role="dialog" aria-modal="true" aria-label="Delivery PIN code">
      <div class="modal-head">
        <div><div class="modal-kicker">INSTANT SERVICEABILITY</div><h2>Choose your delivery location</h2></div>
        <button class="close-button" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <p style="font-size:12px;color:var(--muted);margin-top:0">Enter a 6-digit Indian PIN code to see exact delivery dates and Cash on Delivery eligibility.</p>
        <form id="pin-modal-form" class="form-stack">
          <div class="form-field">
            <label for="modal-pin-input">6-Digit PIN Code</label>
            <input id="modal-pin-input" maxlength="6" pattern="\\d{6}" required value="${escapeHTML(state.pincode.pincode)}" placeholder="e.g. 560001 or 110001" />
          </div>
          <div class="quick-price-chips">
            <button type="button" data-quick-pin="560001">Bengaluru (560001)</button>
            <button type="button" data-quick-pin="400001">Mumbai (400001)</button>
            <button type="button" data-quick-pin="110001">New Delhi (110001)</button>
            <button type="button" data-quick-pin="700001">Kolkata (700001)</button>
          </div>
          <div class="form-error" id="pin-modal-error"></div>
          <button class="button button-lime full-button" type="submit">Apply Delivery PIN →</button>
        </form>
      </div>
    </section>
  `, true);
  $$('[data-quick-pin]').forEach(b => b.addEventListener('click', () => { $('#modal-pin-input').value = b.dataset.quickPin; $('#pin-modal-form').requestSubmit(); }));
  $('#pin-modal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const info = await api(`/api/serviceability?pincode=${encodeURIComponent($('#modal-pin-input').value.trim())}`);
      state.pincode = info;
      localStorage.setItem('shopnex-pincode', JSON.stringify(info));
      renderPincodeHeader();
  const urlRef = new URLSearchParams(location.search).get('ref');
  if (urlRef && /^[A-Za-z0-9_-]{3,40}$/.test(urlRef.trim())) {
    localStorage.setItem('shopnex-ref', urlRef.trim().toUpperCase());
  }
  renderReferSection();
      closeOverlay();
      showToast(`📍 Delivering to ${info.city}: ${info.etaText}`);
    } catch (err) {
      $('#pin-modal-error').textContent = err.message;
    }
  });
}

function openWishlist() {
  const saved = [...state.wishlist].map(id => state.catalog.get(id)).filter(Boolean);
  showOverlay(`<aside class="panel" role="dialog" aria-modal="true" aria-label="Saved favourites"><div class="panel-head"><h2>Wishlist <span style="font-size:12px;color:var(--muted);font-weight:600">(${saved.length})</span></h2><button class="close-button" aria-label="Close">×</button></div><div class="panel-body">${saved.length ? saved.map(product => `<div class="cart-item"><img src="${escapeHTML(product.image)}" alt="" /><div><h3>${escapeHTML(product.title)}</h3><small>${escapeHTML(product.category)}</small><div class="cart-item-price" style="margin-top:6px">${money(product.price)}</div><div class="saved-item-actions"><button data-saved-view="${product.id}">3D View</button><button data-saved-add="${product.id}">Add to Cart</button></div></div><button class="remove-item" data-saved-remove="${product.id}" aria-label="Remove saved item">×</button></div>`).join('') : `<div class="cart-empty"><div class="empty-bag" style="color:#f08c9a">♡</div><strong>Your Wishlist is empty.</strong><p>Save your favourite 3D finds to compare or buy later.</p><button class="button button-lime" id="saved-continue">Explore products <span>→</span></button></div>`}</div></aside>`, false);
  $('#saved-continue')?.addEventListener('click', () => closeOverlay());
  $$('[data-saved-view]').forEach(button => button.addEventListener('click', () => openProduct(Number(button.dataset.savedView))));
  $$('[data-saved-add]').forEach(button => button.addEventListener('click', () => { addToCart(Number(button.dataset.savedAdd)); }));
  $$('[data-saved-remove]').forEach(button => button.addEventListener('click', () => { state.wishlist.delete(Number(button.dataset.savedRemove)); persistWishlist(); renderProducts(); openWishlist(); }));
}

async function openProduct(id, initialMode = 'photo') {
  const cached = state.catalog.get(id);
  if (!cached) return;
  recordRecent(id);

  let product = cached;
  let reviews = [];
  let questions = [];
  try {
    const detail = await api(`/api/products/${id}`);
    product = detail.product;
    reviews = detail.reviews || [];
    questions = detail.questions || [];
    state.catalog.set(id, product);
  } catch { /* fallback to cached */ }
  const variants = Array.isArray(product.variants) ? product.variants : [];
  let selectedVariant = state.cartVariants[id] || (variants[0] || '');
  const comboProd = [...state.catalog.values()].find(p => p.id !== product.id && p.stock > 0 && p.category === product.category)
    || [...state.catalog.values()].find(p => p.id !== product.id && p.stock > 0) || null;

  const gallery = (Array.isArray(product.images) && product.images.length) ? product.images.slice(0, 5) : [product.image].filter(Boolean);
  let activeImgIdx = 0;
  const off = product.mrp > 0 ? Math.round((1 - product.price / product.mrp) * 100) : 0;
  const colors = product.colors?.length ? product.colors : [{ name: 'Flipkart Blue', hex: '#2874f0' }, { name: 'Obsidian', hex: '#1e2638' }];
  let viewMode = (initialMode === '3d' || initialMode === 'ar') ? initialMode : 'photo';
  let autoRotate = true;
  let exploded = false;
  let wire = false;

  showOverlay(`
    <section class="modal wide" role="dialog" aria-modal="true" aria-label="Product 3D Studio">
      <div class="modal-head">
        <div>
          <div class="modal-kicker">${escapeHTML(product.brand || 'SHOPNEX')} · ${escapeHTML(product.category)}</div>
          <h2>${escapeHTML(product.title)}</h2>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <button type="button" class="button button-outline" id="detail-copy-link" style="min-height:32px;padding:0 10px;font-size:11px">🔗 Copy Link</button>
          <a class="button button-lime" href="https://wa.me/?text=${encodeURIComponent(`${product.title} — Only ${money(product.price)} on SHOPNEX! Check in 3D: ${location.origin}/?product=${product.id}`)}" target="_blank" rel="noopener" style="min-height:32px;padding:0 10px;font-size:11px">💬 Share</a>
          <button class="close-button" aria-label="Close">×</button>
        </div>
      </div>
      <div class="modal-body" style="padding:0">
      <div class="product-detail">
        <div class="detail-media-col">
          <div class="detail-stage-box ${viewMode === 'photo' ? 'photo-mode' : viewMode === 'ar' ? 'ar-mode' : ''}" id="detail-stage-box">
            <div class="detail-mode-switch">
              <button class="${viewMode === 'photo' ? 'active' : ''}" data-stage-mode="photo">🖼 Photos</button>
              <button class="${viewMode === '3d' ? 'active' : ''}" data-stage-mode="3d">◈ 3D View</button>
              <button class="${viewMode === 'ar' ? 'active' : ''}" data-stage-mode="ar">📷 AR Room</button>
            </div>
            <span class="stage-counter-pill" id="stage-counter-pill" ${viewMode === 'photo' ? '' : 'hidden'}>1 / ${gallery.length}</span>
            <button type="button" class="stage-arrow prev" id="stage-prev" aria-label="Previous image" ${viewMode === 'photo' && gallery.length > 1 ? '' : 'hidden'}>‹</button>
            <button type="button" class="stage-arrow next" id="stage-next" aria-label="Next image or 3D view" ${viewMode === 'photo' ? '' : 'hidden'}>›</button>
            <div id="ar-stage-backdrop" class="ar-stage-backdrop" hidden></div>
            <div id="detail-stage-content" style="width:100%;height:100%;position:relative;z-index:2"></div>
            <div class="ar-controls-bar" id="ar-controls-bar" hidden>
              <button type="button" id="ar-room-toggle" title="Switch between Live Camera & Room Backdrops">🏠 Room Studio</button>
              <button type="button" id="ar-upload-room" title="Upload photo of your room/desk">🖼 My Room Photo</button>
              <input type="file" id="ar-room-file" accept="image/*" hidden />
              <label class="ar-scale-wrap">Size <input type="range" id="ar-scale-range" min="2.3" max="6.2" step="0.1" value="3.6" /></label>
              <button type="button" id="ar-snap-btn">📸 Snap</button>
            </div>
            <div class="studio-toolbar" id="studio-toolbar" ${viewMode === 'photo' ? 'hidden' : ''}>
              <div style="display:flex;gap:5px;flex-wrap:wrap">
                <button class="active" id="ctrl-spin">⟳ Auto-Spin</button>
                <button id="ctrl-explode">✦ Explode</button>
                <button id="ctrl-wire">◈ X-Ray</button>
              </div>
              <div style="display:flex;gap:5px">
                <button id="ctrl-zoom-in" title="Zoom in">＋</button>
                <button id="ctrl-zoom-out" title="Zoom out">－</button>
                <button id="ctrl-reset">Reset</button>
              </div>
            </div>
          </div>

          <div class="detail-thumbs" id="detail-thumbs">
            ${gallery.map((imgUrl, idx) => `
              <button type="button" class="detail-thumb-btn ${viewMode === 'photo' && idx === 0 ? 'active' : ''}" data-thumb-idx="${idx}" title="Photo ${idx + 1}">
                <img src="${escapeHTML(imgUrl)}" alt="Photo ${idx + 1}" referrerpolicy="no-referrer" />
              </button>`).join('')}
            <button type="button" class="detail-thumb-btn detail-thumb-3d ${viewMode === '3d' ? 'active' : ''}" data-thumb-mode="3d" title="360° Interactive 3D View">
              <span>◈</span><span>3D View</span>
            </button>
            <button type="button" class="detail-thumb-btn detail-thumb-ar ${viewMode === 'ar' ? 'active' : ''}" data-thumb-mode="ar" title="View in Your Room (AR)">
              <span>📷</span><span>AR Room</span>
            </button>
          </div>

          <div class="detail-cta-row">
            <button class="button button-amber" id="detail-add" ${product.stock < 1 ? 'disabled' : ''}>🛒 ADD TO CART</button>
            <button class="button button-orange" id="detail-buy-now" ${product.stock < 1 ? 'disabled' : ''}>⚡ BUY NOW</button>
          </div>
          ${product.flipkart_url ? `<a class="button button-lime" href="${escapeHTML(product.flipkart_url)}" target="_blank" rel="noopener noreferrer" style="width:100%">🛍️ Buy Directly on Flipkart ↗</a>` : ''}
        </div>

        <div class="detail-info-col">
          <div class="detail-brand-row">
            ${product.is_instant ? `<span class="instant-pill">⚡ ${Number(product.instant_mins || 15)}-Min Instant</span>` : ''}
            ${product.requires_rx ? '<span class="rx-pill">℞ Prescription Required</span>' : ''}
            ${product.assured ? '<span class="assured-mini">🛡 SHOPNEX s-Assured</span>' : ''}
            ${product.badge ? `<span class="status-pill">${escapeHTML(product.badge)}</span>` : ''}
            <span class="product-rating"><span>★ ${Number(product.rating).toFixed(1)}</span> ${Number(product.reviews).toLocaleString('en-IN')} Ratings &amp; Reviews</span>
          </div>

          <h2>${escapeHTML(product.title)}</h2>
          <p style="margin:0;font-size:12px;color:#4f5a70;line-height:1.6">${escapeHTML(product.description)}</p>

          <div class="detail-price">
            <strong>${money(product.price)}</strong>
            <del>${money(product.mrp)}</del>
            <span class="product-off" style="font-size:14px">${off}% off</span>
          </div>
          ${product.delivery_charge === 0 ? '<div style="font-size:12px;font-weight:700;color:#15803d">✓ FREE Express Delivery on this product</div>' : (product.delivery_charge > 0 ? `<div style="font-size:12px;font-weight:700;color:var(--blue)">🚚 Delivery Charge: ${money(product.delivery_charge)}</div>` : (Number(state.paymentConfig?.shippingFee ?? 0) === 0 ? '<div style="font-size:12px;font-weight:700;color:#15803d">✓ FREE Express Delivery</div>' : `<div style="font-size:12px;font-weight:700;color:var(--muted)">🚚 Delivery Charge: ${money(state.paymentConfig.shippingFee)}${Number(state.paymentConfig?.freeShippingMin ?? 0) > 0 ? ` (Free above ${money(state.paymentConfig.freeShippingMin)})` : ''}</div>`))}

          <div>
            <small style="font-size:10px;font-weight:800;color:var(--muted);display:block;margin-bottom:6px">3D COLOR FINISH</small>
            <div class="color-swatches" id="detail-colors">
              ${colors.map((c, idx) => `<button class="color-swatch ${idx === 0 ? 'active' : ''}" data-color-hex="${escapeHTML(c.hex)}"><span class="color-dot" style="background:${escapeHTML(c.hex)}"></span>${escapeHTML(c.name)}</button>`).join('')}
            </div>
          </div>

          ${variants.length ? `
            <div>
              <small style="font-size:10px;font-weight:800;color:var(--muted);display:block;margin-bottom:6px">SELECT SIZE / VARIANT</small>
              <div class="variant-chips" id="detail-variants">
                ${variants.map(v => `<button type="button" class="variant-chip ${v === selectedVariant ? 'active' : ''}" data-var-pick="${escapeHTML(v)}">${escapeHTML(v)}</button>`).join('')}
              </div>
            </div>` : ''}

          ${comboProd ? `
            <div class="combo-box">
              <div style="font-size:11.5px;color:#14532d">
                <strong>🛍️ Frequently Bought Together</strong>
                <div>${escapeHTML(product.title)} + ${escapeHTML(comboProd.title)}</div>
                <small style="color:#15803d;font-weight:800">Combo Total: ${money(product.price + comboProd.price)}</small>
              </div>
              <button type="button" class="button button-lime" id="detail-combo-add" style="min-height:33px;padding:0 12px;font-size:11px">＋ Add Both to Cart</button>
            </div>` : ''}

          <div class="offers-box">
            <strong>🏷️ Available Bank &amp; Sale Offers</strong>
            <ul>
              <li><strong>Bank Offer:</strong> 10% Instant Discount on HDFC &amp; Axis Cards</li>
              <li><strong>Coupon Offer:</strong> Apply <code>SHOPNEX10</code> for extra 10% off at checkout</li>
              <li><strong>No Cost EMI:</strong> Starts from ${money(Math.max(199, Math.round(product.price / 6)))}/month · Earn 🪙 ${Math.min(50, Math.max(10, Math.round(product.price / 100)))} SuperCoins</li>
            </ul>
          </div>

          <div>
            <div class="pincode-checker">
              <span>📍</span>
              <input id="detail-pin-input" maxlength="6" value="${escapeHTML(state.pincode.pincode)}" placeholder="Enter 6-digit PIN" />
              <button id="detail-pin-check">Check</button>
            </div>
            <div class="pincode-result" id="detail-pin-result" style="margin-top:6px">
              ${escapeHTML(state.pincode.etaText)} · Cash on Delivery available · 7-Day Replacement
            </div>
          </div>

          ${product.highlights?.length ? `
            <div>
              <small style="font-size:10px;font-weight:800;color:var(--muted);display:block;margin-bottom:6px">HIGHLIGHTS</small>
              <ul style="margin:0;padding-left:16px;font-size:11.5px;color:#39445c;display:grid;gap:4px">
                ${product.highlights.map(h => `<li>${escapeHTML(h)}</li>`).join('')}
              </ul>
            </div>` : ''}
        </div>
      </div>

      <div class="detail-tabs-wrap">
        <div class="detail-subgrid">
          <div>
            <h3 style="font:800 15px var(--display);margin:0 0 10px">Specifications</h3>
            <table class="specs-table">
              ${(product.specs?.length ? product.specs : [['Brand', product.brand || 'SHOPNEX'], ['Category', product.category], ['Stock', `${product.stock} units`], ['Warranty', '1 Year Standard']]).map(([k, v]) => `<tr><td>${escapeHTML(k)}</td><td>${escapeHTML(v)}</td></tr>`).join('')}
            </table>
          </div>
          <div>
            <h3 style="font:800 15px var(--display);margin:0 0 10px">Customer Reviews (${reviews.length})</h3>
            <div id="detail-reviews-list">
              ${reviews.length ? reviews.slice(0, 6).map(r => `
                <div class="review-item">
                  <div class="review-head"><span class="review-pill">★ ${r.rating}</span><strong style="font-size:11.5px">${escapeHTML(r.title)}</strong></div>
                  <p>${escapeHTML(r.comment)}</p>
                  ${Array.isArray(r.images) && r.images.length ? `<div class="review-photos-row">${r.images.map(img => `<img src="${escapeHTML(img)}" class="review-photo-thumb" alt="Customer review photo" data-zoom-rev-img="${escapeHTML(img)}" />`).join('')}</div>` : ''}
                  <small style="color:var(--muted);font-size:10px">${r.verified_purchase ? '✓ Verified Buyer' : 'Customer'} · ${escapeHTML(r.user_name)}</small>
                </div>`).join('') : '<p style="font-size:12px;color:var(--muted)">No reviews yet. Be the first to review!</p>'}
            </div>
            <form id="review-form" class="form-stack" style="margin-top:12px;padding:12px;background:#f8f9fc;border-radius:9px;border:1px solid var(--line)">
              <strong style="font-size:11.5px">Rate &amp; Review this Product</strong>
              <div class="form-grid">
                <select name="rating" required style="height:36px;border:1px solid var(--line);border-radius:6px;padding:0 8px;font-size:11.5px">
                  <option value="5">★★★★★ (5 - Excellent)</option>
                  <option value="4">★★★★☆ (4 - Very Good)</option>
                  <option value="3">★★★☆☆ (3 - Good)</option>
                  <option value="2">★★☆☆☆ (2 - Fair)</option>
                  <option value="1">★☆☆☆☆ (1 - Poor)</option>
                </select>
                <input name="title" placeholder="Short headline" maxlength="100" style="height:36px;border:1px solid var(--line);border-radius:6px;padding:0 8px;font-size:11.5px" />
              </div>
              <textarea name="comment" required placeholder="Share your experience with this 3D find..." style="height:56px;border:1px solid var(--line);border-radius:6px;padding:8px;font-size:11.5px"></textarea>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <input type="file" id="rev-photo-file" accept="image/*" multiple hidden />
                <button type="button" class="button button-outline" id="rev-photo-pick" style="min-height:32px;padding:0 11px;font-size:11px">📷 Add Photos (Max 3)</button>
                <span id="rev-photo-count" style="font-size:11px;color:var(--muted)">Optional</span>
              </div>
              <div class="review-photos-row" id="rev-photo-previews" hidden></div>
              <button class="button button-outline" type="submit" style="min-height:34px">Submit Review</button>
            </form>
          </div>
        </div>
        <div class="qa-wrap">
          <h3 style="font:800 15px var(--display);margin:0 0 10px">Questions &amp; Answers (${questions.length})</h3>
          <form id="qa-ask-form" class="coupon-row" style="margin-bottom:10px">
            <input id="qa-input" placeholder="Have a question? Ask about size, expiry, warranty..." maxlength="300" required />
            <button type="submit" class="button button-outline" style="min-height:38px;padding:0 13px">Ask Question</button>
          </form>
          <div id="detail-qa-list">
            ${questions.length ? questions.map(q => `
              <div class="qa-item">
                <strong>Q: ${escapeHTML(q.question)}</strong>
                ${q.answer
                  ? `<div class="qa-ans"><strong>A:</strong> ${escapeHTML(q.answer)} <span style="font-size:10px;color:var(--muted)">— ${escapeHTML(q.answered_by || 'Seller')} (${escapeHTML(q.answered_role || 'staff')})</span></div>`
                  : `<div style="margin-top:5px;display:flex;align-items:center;gap:8px"><span style="font-size:11px;color:var(--muted)">Awaiting answer</span>${state.user ? `<button type="button" class="danger-link" data-qa-ans="${q.id}">Answer this →</button>` : ''}</div>`}
              </div>`).join('') : '<p style="font-size:12px;color:var(--muted);margin:0">No questions yet. Ask the first question!</p>'}
          </div>
        </div>
      </div>
      ${(() => {
        const sameCat = [...state.catalog.values()].filter(p => p.id !== product.id && p.category === product.category);
        const others = sameCat.length >= 4 ? sameCat : [...sameCat, ...[...state.catalog.values()].filter(p => p.id !== product.id && p.category !== product.category)];
        const related = others.slice(0, 5);
        return related.length ? `
          <div class="related-products-wrap">
            <h3 style="font:800 15px var(--display);margin:0 0 10px">Similar &amp; Related Products</h3>
            <div class="related-rail">
              ${related.map(rp => `
                <button type="button" class="related-card" data-rel-pid="${rp.id}">
                  <img src="${escapeHTML(rp.image)}" alt="${escapeHTML(rp.title)}" referrerpolicy="no-referrer" />
                  <strong>${escapeHTML(rp.title)}</strong>
                  <span>${money(rp.price)}</span>
                </button>`).join('')}
            </div>
          </div>` : '';
      })()}
      </div>
    </section>
  `, true);

  const stageBox = $('#detail-stage-box');
  const stageContent = $('#detail-stage-content');
  const arBackdrop = $('#ar-stage-backdrop');
  const arBar = $('#ar-controls-bar');
  const toolbar = $('#studio-toolbar');
  let activeColor = colors[0].hex;
  let arRoomPreset = 0; // 0 = live camera, 1 = modern desk, 2 = cozy room, 3 = custom photo
  let customRoomDataUrl = '';

  const applyRoomBackdrop = () => {
    const presets = ['desk', 'living', 'studio'];
    arBackdrop.innerHTML = `<div class="ar-room-scene ar-room-${presets[arRoomPreset % presets.length]}"><span class="ar-room-badge">🏠 VIRTUAL ROOM AR · DRAG TO PLACE &amp; SPIN</span></div>`;
  };

  async function startArView() {
    stopArCamera();
    arBackdrop.hidden = false;
    arBar.hidden = false;
    if (customRoomDataUrl && arRoomPreset === 99) {
      arBackdrop.innerHTML = `<img src="${customRoomDataUrl}" class="ar-custom-bg" alt="Your room" /><span class="ar-room-badge">🖼 YOUR ROOM AR · DRAG 3D OBJECT TO ROTATE</span>`;
      return;
    }
    if (arRoomPreset > 0 || !navigator.mediaDevices?.getUserMedia) {
      applyRoomBackdrop();
      return;
    }
    arBackdrop.innerHTML = `<video id="ar-camera-video" class="ar-camera-video" autoplay playsinline muted></video><span class="ar-room-badge">📷 LIVE CAMERA AR · POINT AT YOUR DESK OR ROOM</span>`;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
      if (viewMode !== 'ar') {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      arStream = stream;
      const vid = $('#ar-camera-video', arBackdrop);
      if (vid) vid.srcObject = stream;
    } catch {
      arRoomPreset = 1;
      applyRoomBackdrop();
      showToast('Camera unavailable/blocked — switched to Virtual Room AR (or upload your room photo).');
    }
  }

  const counterPill = $('#stage-counter-pill');
  const prevBtn = $('#stage-prev');
  const nextBtn = $('#stage-next');

  function syncActiveControls() {
    $$('[data-stage-mode]').forEach(b => b.classList.toggle('active', b.dataset.stageMode === viewMode));
    $$('[data-thumb-idx]').forEach(b => b.classList.toggle('active', viewMode === 'photo' && Number(b.dataset.thumbIdx) === activeImgIdx));
    $$('[data-thumb-mode]').forEach(b => b.classList.toggle('active', b.dataset.thumbMode === viewMode));
    if (counterPill) {
      counterPill.hidden = viewMode !== 'photo';
      counterPill.textContent = `${activeImgIdx + 1} / ${gallery.length}`;
    }
    if (prevBtn) prevBtn.hidden = viewMode === 'photo' ? gallery.length <= 1 : viewMode !== '3d';
    if (nextBtn) nextBtn.hidden = viewMode !== 'photo';
  }

  function renderStage() {
    if (modalViewer) { modalViewer.destroy(); modalViewer = null; }
    if (viewMode !== 'ar') {
      stopArCamera();
      arBackdrop.hidden = true;
      arBackdrop.innerHTML = '';
      arBar.hidden = true;
    }
    stageBox.classList.toggle('photo-mode', viewMode === 'photo');
    stageBox.classList.toggle('ar-mode', viewMode === 'ar');
    toolbar.hidden = viewMode === 'photo';
    syncActiveControls();
    if (viewMode === '3d' || viewMode === 'ar') {
      modalViewer = mount3DViewer(stageContent, {
        modelType: product.model3d || 'box',
        primaryColor: activeColor,
        autoRotate: viewMode === 'ar' ? false : autoRotate,
        hidePedestal: viewMode === 'ar',
        initialZoom: viewMode === 'ar' ? Number($('#ar-scale-range')?.value || 3.6) : 4.2,
      });
      modalViewer.setExploded(exploded);
      modalViewer.setWireframe(wire);
      if (viewMode === 'ar') startArView();
    } else {
      const currentImg = gallery[activeImgIdx] || product.image;
      stageContent.innerHTML = `<img src="${escapeHTML(currentImg)}" alt="${escapeHTML(product.title)} (${activeImgIdx + 1})" referrerpolicy="no-referrer" />`;
    }
  }
  renderStage();

  $$('[data-stage-mode]').forEach(btn => btn.addEventListener('click', () => {
    viewMode = btn.dataset.stageMode;
    renderStage();
  }));
  $$('[data-thumb-idx]').forEach(btn => btn.addEventListener('click', () => {
    activeImgIdx = Number(btn.dataset.thumbIdx);
    viewMode = 'photo';
    renderStage();
  }));
  $$('[data-thumb-mode]').forEach(btn => btn.addEventListener('click', () => {
    viewMode = btn.dataset.thumbMode;
    renderStage();
  }));
  prevBtn?.addEventListener('click', () => {
    if (viewMode === '3d') {
      viewMode = 'photo';
      activeImgIdx = gallery.length - 1;
    } else {
      activeImgIdx = activeImgIdx > 0 ? activeImgIdx - 1 : gallery.length - 1;
    }
    renderStage();
  });
  nextBtn?.addEventListener('click', () => {
    if (activeImgIdx < gallery.length - 1) {
      activeImgIdx += 1;
    } else {
      viewMode = '3d';
    }
    renderStage();
  });

  $('#ar-scale-range')?.addEventListener('input', (e) => modalViewer?.setZoom(Number(e.target.value)));
  $('#ar-room-toggle')?.addEventListener('click', () => {
    arRoomPreset = arRoomPreset === 0 ? 1 : (arRoomPreset >= 3 ? 0 : arRoomPreset + 1);
    startArView();
  });
  $('#ar-upload-room')?.addEventListener('click', () => $('#ar-room-file')?.click());
  $('#ar-room-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      customRoomDataUrl = String(reader.result || '');
      arRoomPreset = 99;
      startArView();
    };
    reader.readAsDataURL(file);
  });
  $('#ar-snap-btn')?.addEventListener('click', () => {
    const glCanvas = modalViewer?.getCanvas?.();
    if (!glCanvas) return;
    const out = document.createElement('canvas');
    out.width = glCanvas.width || 960;
    out.height = glCanvas.height || 540;
    const ctx = out.getContext('2d');
    const vid = $('#ar-camera-video', arBackdrop);
    const customImg = $('.ar-custom-bg', arBackdrop);
    if (vid && vid.videoWidth) {
      ctx.drawImage(vid, 0, 0, out.width, out.height);
    } else if (customImg && customImg.complete) {
      ctx.drawImage(customImg, 0, 0, out.width, out.height);
    } else {
      const grad = ctx.createLinearGradient(0, 0, 0, out.height);
      grad.addColorStop(0, '#dbe6f6'); grad.addColorStop(0.65, '#f2ede4'); grad.addColorStop(1, '#c9b393');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, out.width, out.height);
    }
    ctx.drawImage(glCanvas, 0, 0, out.width, out.height);
    const a = document.createElement('a');
    a.href = out.toDataURL('image/png');
    a.download = `shopnex-ar-${product.id}.png`;
    a.click();
    showToast('📸 AR Room Snapshot saved!');
  });

  $('#ctrl-spin').addEventListener('click', () => { autoRotate = !autoRotate; $('#ctrl-spin').classList.toggle('active', autoRotate); modalViewer?.setAutoRotate(autoRotate); });
  $('#ctrl-explode').addEventListener('click', () => { exploded = !exploded; $('#ctrl-explode').classList.toggle('active', exploded); modalViewer?.setExploded(exploded); });
  $('#ctrl-wire').addEventListener('click', () => { wire = !wire; $('#ctrl-wire').classList.toggle('active', wire); modalViewer?.setWireframe(wire); });
  $('#ctrl-zoom-in').addEventListener('click', () => modalViewer?.zoomIn());
  $('#ctrl-zoom-out').addEventListener('click', () => modalViewer?.zoomOut());
  $('#ctrl-reset').addEventListener('click', () => {
    exploded = false; wire = false;
    $('#ctrl-explode').classList.remove('active');
    $('#ctrl-wire').classList.remove('active');
    modalViewer?.resetView();
  });

  $$('#detail-colors [data-color-hex]').forEach(btn => btn.addEventListener('click', () => {
    $$('#detail-colors [data-color-hex]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeColor = btn.dataset.colorHex;
    modalViewer?.setColor(activeColor);
  }));

  $('#detail-pin-check').addEventListener('click', async () => {
    const pin = $('#detail-pin-input').value.trim();
    try {
      const res = await api(`/api/serviceability?pincode=${encodeURIComponent(pin)}`);
      state.pincode = res;
      localStorage.setItem('shopnex-pincode', JSON.stringify(res));
      renderPincodeHeader();
  const urlRef = new URLSearchParams(location.search).get('ref');
  if (urlRef && /^[A-Za-z0-9_-]{3,40}$/.test(urlRef.trim())) {
    localStorage.setItem('shopnex-ref', urlRef.trim().toUpperCase());
  }
  renderReferSection();
      $('#detail-pin-result').style.color = 'var(--green)';
      $('#detail-pin-result').textContent = `✓ ${res.city}: ${res.etaText} · COD Available`;
    } catch (err) {
      $('#detail-pin-result').style.color = '#c62828';
      $('#detail-pin-result').textContent = err.message;
    }
  });

  $('#detail-add')?.addEventListener('click', () => { addToCart(id); closeOverlay(); });
  $('#detail-buy-now')?.addEventListener('click', () => {
    addToCart(id, true);
    if (!state.user) {
      showToast('Please login to complete Buy Now.');
      openAuth('login');
      return;
    }
    const rows = [{ product, quantity: Number(state.cart[id] || 1) }];
    openCheckout(rows, product.price * rows[0].quantity);
  });

  let reviewPhotos = [];
  $$('[data-var-pick]').forEach(btn => btn.addEventListener('click', () => {
    $$('[data-var-pick]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    selectedVariant = btn.dataset.varPick;
    state.cartVariants[id] = selectedVariant;
    localStorage.setItem('shopnex-cart-variants', JSON.stringify(state.cartVariants));
  }));
  $('#detail-combo-add')?.addEventListener('click', () => {
    if (selectedVariant) {
      state.cartVariants[id] = selectedVariant;
      localStorage.setItem('shopnex-cart-variants', JSON.stringify(state.cartVariants));
    }
    addToCart(product.id, true);
    if (comboProd) addToCart(comboProd.id, true);
    showToast('🛍️ Both combo items added to Cart!');
  });
  $('#qa-ask-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.user) { showToast('Please sign in to ask a question.'); openAuth('login'); return; }
    const q = $('#qa-input').value.trim();
    if (q.length < 5) return showToast('Enter at least 5 characters.');
    try {
      await api(`/api/products/${id}/questions`, { method: 'POST', body: JSON.stringify({ question: q }) });
      showToast('❓ Question posted! Seller/Admin will reply soon.');
      openProduct(id, viewMode);
    } catch (err) { showToast(err.message); }
  });
  $$('[data-qa-ans]').forEach(btn => btn.addEventListener('click', async () => {
    const ans = window.prompt('Write your answer for the customer:');
    if (!ans || ans.trim().length < 2) return;
    try {
      await api(`/api/questions/${btn.dataset.qaAns}/answer`, { method: 'POST', body: JSON.stringify({ answer: ans.trim() }) });
      showToast('✓ Answer posted!');
      openProduct(id, viewMode);
    } catch (err) { showToast(err.message); }
  }));
  $('#detail-copy-link')?.addEventListener('click', async () => {
    const shareUrl = `${location.origin}/?product=${product.id}`;
    try { await navigator.clipboard.writeText(shareUrl); } catch {}
    showToast('🔗 Product link copied! Share anywhere.');
  });
  $$('[data-rel-pid]').forEach(btn => btn.addEventListener('click', () => openProduct(Number(btn.dataset.relPid))));
  $$('[data-zoom-rev-img]').forEach(img => img.addEventListener('click', () => {
    const w = window.open('', '_blank');
    if (w) w.document.write(`<img src="${img.dataset.zoomRevImg}" style="max-width:100%;height:auto;display:block;margin:auto" />`);
  }));
  $('#rev-photo-pick')?.addEventListener('click', () => $('#rev-photo-file')?.click());
  $('#rev-photo-file')?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])].slice(0, 3);
    reviewPhotos = [];
    for (const f of files) {
      try { reviewPhotos.push(await compressProductPhotoFile(f)); } catch {}
    }
    const prev = $('#rev-photo-previews');
    const cnt = $('#rev-photo-count');
    if (cnt) cnt.textContent = reviewPhotos.length ? `${reviewPhotos.length} photo(s) ready` : 'Optional';
    if (prev) {
      prev.hidden = !reviewPhotos.length;
      prev.innerHTML = reviewPhotos.map(u => `<img src="${u}" class="review-photo-thumb" alt="Preview" />`).join('');
    }
  });

  $('#review-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.user) { showToast('Please sign in first to submit a review.'); openAuth('login'); return; }
    const form = Object.fromEntries(new FormData(e.currentTarget).entries());
    try {
      const res = await api(`/api/products/${id}/reviews`, { method: 'POST', body: JSON.stringify({ rating: Number(form.rating), title: form.title, comment: form.comment, images: reviewPhotos }) });
      const msg = res.superCoinsAwarded > 0
        ? `Thank you! Verified review is live ★ (+${res.superCoinsAwarded} SuperCoins)`
        : 'Thank you! Your review is live ★ (Verified orders earn +10 SuperCoins)';
      showToast(msg);
      if (typeof res.superCoins === 'number') syncCoins(res.superCoins);
      const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
      openProduct(id, viewMode);
    } catch (err) { showToast(err.message); }
  });
}

async function openCart() {
  try { state.paymentConfig = await api('/api/payment-config'); } catch {}
  const rows = Object.entries(state.cart).map(([id, quantity]) => ({ product: state.catalog.get(Number(id)), quantity: Number(quantity) })).filter(row => row.product);
  const subtotal = rows.reduce((sum, row) => sum + row.product.price * row.quantity, 0);
  const shipping = calcShipping(subtotal, rows);
  const freeMin = Number(state.paymentConfig?.freeShippingMin ?? 499);
  const hasDefaultRow = rows.some(r => (r?.product?.delivery_charge ?? r?.delivery_charge ?? null) === null);
  const savedRows = (state.savedForLater || []).map(pid => state.catalog.get(Number(pid))).filter(Boolean);
  showOverlay(`<aside class="panel" role="dialog" aria-modal="true" aria-label="Your shopping cart"><div class="panel-head"><h2>My Cart <span style="font-size:12px;color:var(--muted);font-weight:600">(${rows.reduce((sum, row) => sum + row.quantity, 0)} items)</span></h2><button class="close-button" aria-label="Close">×</button></div><div class="panel-body">
    ${rows.length ? `<div>${rows.map(({ product, quantity }) => `<div class="cart-item"><img src="${escapeHTML(product.image)}" alt="" /><div><h3>${escapeHTML(product.title)}</h3><small>${escapeHTML(product.brand || product.category)}${state.cartVariants[product.id] ? ` · <strong>${escapeHTML(state.cartVariants[product.id])}</strong>` : ''}</small><div class="qty-control"><button data-qty-minus="${product.id}" aria-label="Decrease quantity">−</button><span>${quantity}</span><button data-qty-plus="${product.id}" aria-label="Increase quantity">+</button><button type="button" class="danger-link" style="margin-left:8px;font-size:10.5px" data-save-later="${product.id}">Save for later</button></div></div><div><div class="cart-item-price">${money(product.price * quantity)}</div><button class="remove-item" data-remove="${product.id}" aria-label="Remove item">×</button></div></div>`).join('')}</div>
      <div class="cart-shipping-note">${shipping === 0 ? '✓ Yay! FREE Express Delivery unlocked.' : (hasDefaultRow && freeMin > 0 ? `Add ${money(Math.max(1, freeMin - subtotal))} more for FREE delivery.` : `Delivery charge ${money(shipping)} applied.`)}</div><div class="cart-summary"><div class="cart-summary-row"><span>Price (${rows.reduce((s, r) => s + r.quantity, 0)} items)</span><strong>${money(subtotal)}</strong></div><div class="cart-summary-row"><span>Delivery Charges</span><strong>${shipping ? money(shipping) : 'FREE'}</strong></div><div class="cart-summary-row total"><span>Total Amount</span><strong>${money(subtotal + shipping)}</strong></div></div><button class="button button-orange full-button" id="checkout-button">PLACE ORDER →</button><p class="fine-print">Safe and Secure Payments · 100% Authentic Products · Use code SHOPNEX10 on next step</p>`
      : `<div class="cart-empty"><div class="empty-bag">🛒</div><strong>Your Cart is empty!</strong><p>Explore our 3D products and add items to your cart.</p><button class="button button-lime" id="keep-shopping">Shop Now <span>→</span></button></div>`}
    ${savedRows.length ? `<div class="saved-later-wrap"><strong style="font-size:12px;display:block;margin-bottom:8px">💾 Saved for Later (${savedRows.length})</strong>${savedRows.map(sp => `<div class="cart-item"><img src="${escapeHTML(sp.image)}" alt="" /><div><h3>${escapeHTML(sp.title)}</h3><small>${money(sp.price)}</small><div style="margin-top:5px;display:flex;gap:10px"><button type="button" class="danger-link" data-move-cart="${sp.id}">Move to Cart</button><button type="button" class="danger-link" style="color:#dc2626" data-del-saved="${sp.id}">Remove</button></div></div></div>`).join('')}</div>` : ''}
    </div></aside>`, false);
  $('#keep-shopping')?.addEventListener('click', () => closeOverlay());
  $$('[data-qty-minus]').forEach(button => button.addEventListener('click', () => changeQuantity(Number(button.dataset.qtyMinus), -1)));
  $$('[data-qty-plus]').forEach(button => button.addEventListener('click', () => changeQuantity(Number(button.dataset.qtyPlus), 1)));
  $$('[data-save-later]').forEach(btn => btn.addEventListener('click', () => {
    const pid = Number(btn.dataset.saveLater);
    delete state.cart[pid];
    if (!state.savedForLater.includes(pid)) state.savedForLater.push(pid);
    localStorage.setItem('shopnex-saved', JSON.stringify(state.savedForLater));
    persistCart();
    openCart();
    showToast('💾 Item moved to Saved for Later');
  }));
  $$('[data-move-cart]').forEach(btn => btn.addEventListener('click', () => {
    const pid = Number(btn.dataset.moveCart);
    state.savedForLater = state.savedForLater.filter(x => Number(x) !== pid);
    localStorage.setItem('shopnex-saved', JSON.stringify(state.savedForLater));
    addToCart(pid, true);
    openCart();
  }));
  $$('[data-del-saved]').forEach(btn => btn.addEventListener('click', () => {
    const pid = Number(btn.dataset.delSaved);
    state.savedForLater = state.savedForLater.filter(x => Number(x) !== pid);
    localStorage.setItem('shopnex-saved', JSON.stringify(state.savedForLater));
    openCart();
  }));
  $$('[data-remove]').forEach(button => button.addEventListener('click', () => { delete state.cart[button.dataset.remove]; persistCart(); openCart(); }));
  $('#checkout-button')?.addEventListener('click', () => {
    if (!state.user) { showToast('Login to complete your order.'); openAuth('login'); return; }
    openCheckout(rows, subtotal);
  });
}

function changeQuantity(id, delta) {
  const next = Number(state.cart[id] || 0) + delta;
  const product = state.catalog.get(id);
  if (next > (product?.stock || 0)) return showToast(`Only ${product.stock} left in stock.`);
  if (next <= 0) delete state.cart[id]; else state.cart[id] = next;
  persistCart(); openCart();
}

async function openCheckout(rows, subtotal) {
  try { state.paymentConfig = await api('/api/payment-config'); } catch {}
  if (state.paymentConfig?.festival) applyFestivalTheme(state.paymentConfig.festival);
  const activeFest = state.paymentConfig?.festival;
  let couponCode = '';
  let couponDiscount = 0;
  if (activeFest && activeFest.festivalId !== 'default' && activeFest.autoApply && activeFest.couponCode && Number(activeFest.discountPct) > 0) {
    couponCode = activeFest.couponCode.toUpperCase();
    couponDiscount = Math.min(Math.round(subtotal * (Number(activeFest.discountPct) / 100)), Number(activeFest.maxDiscount || 2000));
  }
  let useCoins = false;
  let useCashWallet = Number(state.user?.walletBalance || 0) > 0;
  let checkoutLat = Number.isFinite(state.instantZone?.lat) ? state.instantZone.lat : null;
  let checkoutLng = Number.isFinite(state.instantZone?.lng) ? state.instantZone.lng : null;
  let checkoutGpsLabel = checkoutLat !== null ? `Verified 2 km Zone GPS (${checkoutLat.toFixed(4)}, ${checkoutLng.toFixed(4)})` : '';
  let prescriptionImg = '';
  const needsRx = rows.some(r => Boolean(r.product.requires_rx));
  const allInstant = rows.length > 0 && rows.every(r => Boolean(r.product.is_instant));
  const instantEta = allInstant ? Math.max(...rows.map(r => Number(r.product.instant_mins || 15))) : 0;
  const coinsBal = Math.max(0, Number(state.user?.superCoins ?? state.superCoins ?? 0));
  const cashWalletBal = Math.max(0, Number(state.user?.walletBalance ?? 0));

  const calcTotals = () => {
    const afterCoupon = Math.max(0, subtotal - couponDiscount);
    const maxCoins = Math.min(coinsBal, Math.floor(afterCoupon * 0.5));
    const coinsUsed = useCoins ? maxCoins : 0;
    const afterCoins = Math.max(0, afterCoupon - coinsUsed);
    const shipping = calcShipping(afterCoupon, rows);
    const grossTotal = Number((afterCoins + shipping).toFixed(2));
    const walletUsed = useCashWallet ? Number(Math.min(cashWalletBal, grossTotal).toFixed(2)) : 0;
    const total = Number(Math.max(0, grossTotal - walletUsed).toFixed(2));
    return { afterCoupon, maxCoins, coinsUsed, shipping, grossTotal, walletUsed, total };
  };

  showOverlay(`<section class="modal wide" role="dialog" aria-modal="true" aria-label="Checkout">
    <div class="modal-head"><div><div class="modal-kicker">SECURE CHECKOUT &amp; WALLET</div><h2>Delivery Address &amp; Payment</h2></div><button class="close-button" aria-label="Close">×</button></div>
    <div class="modal-body">
      <form class="form-stack" id="checkout-form">
        ${allInstant ? `<div style="padding:9px 12px;border-radius:10px;background:${state.instantZone.checked && !state.instantZone.available ? '#fef2f2;border:1px solid #fecaca;color:#991b1b' : '#ecfdf5;border:1px solid #6ee7b7;color:#065f46'};font-size:12px;font-weight:700">${state.instantZone.checked && !state.instantZone.available ? `⚠️ Outside ${state.instantZone.maxKm} km Instant Zone (${state.instantZone.distanceKm} km from ${escapeHTML(state.instantZone.hubLabel)}). Instant orders sirf ${state.instantZone.maxKm} km ke andar hi place ho sakte hain.` : `⚡ Blinkit-Style ${state.instantZone.maxKm} km Instant Dispatch Active — ETA ~${instantEta} mins!`}</div>` : ''}
        ${needsRx ? `
          <div style="padding:11px 13px;border-radius:10px;background:#fff1f2;border:1px solid #fda4af">
            <div style="font-size:12px;font-weight:800;color:#be123c;margin-bottom:4px">℞ Doctor Prescription Required (Medical Safety)</div>
            <div style="font-size:11px;color:#881337;margin-bottom:8px">Is order me Rx medicine hai — apna valid prescription photo upload karein:</div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              <input type="file" id="checkout-rx-file" accept="image/*" style="font-size:11px" />
              <span id="checkout-rx-status" style="font-size:11px;font-weight:700;color:#be123c">No prescription uploaded</span>
            </div>
          </div>` : ''}
        <div class="form-grid">
          <div class="form-field"><label for="ship-name">Full name</label><input id="ship-name" name="name" required maxlength="100" value="${escapeHTML(state.user?.name || '')}" /></div>
          <div class="form-field"><label for="ship-phone">Mobile number</label><input id="ship-phone" name="phone" type="tel" required maxlength="30" placeholder="10-digit mobile" value="${escapeHTML(state.user?.phone || '')}" /></div>
        </div>
        <div class="form-field"><label for="ship-address">House / Street / Locality</label><input id="ship-address" name="line1" required maxlength="180" placeholder="Flat no., building, street, landmark" value="${escapeHTML(state.user?.address?.line1 || '')}" /></div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 11px;border-radius:9px;background:#f0fdf4;border:1px solid #bbf7d0">
          <div style="font-size:11px;color:#14532d">
            <strong>📍 Exact Delivery GPS Location (Recommended):</strong>
            <span id="checkout-gps-status">Optional — Share your live GPS so Delivery Boy finds you on real map</span>
          </div>
          <button type="button" class="button button-outline" id="checkout-gps-btn" style="min-height:32px;padding:0 11px;font-size:11px;border-color:#22c55e;color:#15803d">📡 Use My Current GPS</button>
        </div>
        <div class="form-grid">
          <div class="form-field"><label for="ship-city">City</label><input id="ship-city" name="city" required maxlength="80" value="${escapeHTML(state.user?.address?.city || state.pincode.city.split('/')[0].trim())}" /></div>
          <div class="form-field"><label for="ship-state">State</label><input id="ship-state" name="state" required maxlength="80" placeholder="e.g. Madhya Pradesh" value="${escapeHTML(state.user?.address?.state || '')}" /></div>
        </div>
        <div class="form-grid">
          <div class="form-field"><label for="ship-pin">PIN code</label><input id="ship-pin" name="pincode" required maxlength="12" value="${escapeHTML(state.user?.address?.pincode || state.pincode.pincode)}" /></div>
          <div class="form-field">
            <label for="coupon-input">Promo Code (Try SHOPNEX10 or FLIP3D)</label>
            <div class="coupon-row">
              <input id="coupon-input" placeholder="Enter coupon" />
              <button type="button" class="button button-outline" id="apply-coupon" style="min-height:40px">Apply</button>
            </div>
          </div>
        </div>

        <div class="coins-wallet-box">
          <label class="coins-wallet-toggle">
            <input type="checkbox" id="redeem-coins-toggle" ${coinsBal < 1 ? 'disabled' : ''} />
            <div>
              <strong>🪙 Pay using SHOPNEX SuperCoins Wallet</strong>
              <small id="coins-wallet-sub"></small>
            </div>
          </label>
          <span class="coins-bal-pill">Balance: ${coinsBal} 🪙</span>
        </div>

        <div class="coins-wallet-box cash-wallet-box">
          <label class="coins-wallet-toggle">
            <input type="checkbox" id="use-cash-wallet-toggle" ${cashWalletBal <= 0 ? 'disabled' : (useCashWallet ? 'checked' : '')} />
            <div>
              <strong>💳 Use SHOPNEX Wallet Balance (Return Refunds)</strong>
              <small id="cash-wallet-sub"></small>
            </div>
          </label>
          <span class="coins-bal-pill">Wallet: ${money(cashWalletBal)}</span>
        </div>

        <div class="form-field" id="payment-method-wrap">
          <label>Select Payment Method <small id="remaining-pay-hint" style="color:var(--blue);font-weight:700"></small></label>
          <div class="payment-options">
            <label class="payment-option"><input type="radio" name="paymentMethod" value="UPI" checked /> 📱 UPI QR (GPay / PhonePe / Paytm)</label>
            <label class="payment-option"><input type="radio" name="paymentMethod" value="CARD" /> 💳 Credit / Debit Card</label>
            <label class="payment-option"><input type="radio" name="paymentMethod" value="NETBANKING" /> 🏦 Net Banking</label>
            <label class="payment-option"><input type="radio" name="paymentMethod" value="COD" /> 💵 Cash on Delivery</label>
          </div>
        </div>

        <div class="checkout-total-box" id="checkout-summary-box"></div>
        <div class="form-error" id="checkout-error"></div>
        <button class="button button-orange full-button" id="checkout-submit-btn" type="submit">Proceed to Payment →</button>
      </form>
    </div></section>`, true);

  function refreshSummary() {
    const t = calcTotals();
    const coinSub = $('#coins-wallet-sub');
    if (coinSub) {
      coinSub.textContent = coinsBal < 1
        ? 'Place orders or review products to earn SuperCoins (1 Coin = ₹1).'
        : `Redeem up to ${t.maxCoins} SuperCoins & save ${money(t.maxCoins)} instantly (1 Coin = ₹1).`;
    }
    const cashSub = $('#cash-wallet-sub');
    if (cashSub) {
      cashSub.textContent = cashWalletBal <= 0
        ? 'Returned order refunds credited by Admin appear here to spend 100%.'
        : `Apply ${money(t.walletUsed)} from your Wallet towards this order.`;
    }
    const payWrap = $('#payment-method-wrap');
    const remHint = $('#remaining-pay-hint');
    const submitBtn = $('#checkout-submit-btn');
    if (payWrap) payWrap.hidden = t.total <= 0;
    if (remHint) remHint.textContent = t.walletUsed > 0 && t.total > 0 ? `(For remaining ${money(t.total)})` : '';
    if (submitBtn) submitBtn.textContent = t.total <= 0 ? `💳 Pay ${money(t.walletUsed)} via Wallet · Place Order →` : 'Proceed to Payment →';

    $('#checkout-summary-box').innerHTML = `
      <div><span>Items (${rows.reduce((s, r) => s + r.quantity, 0)})</span><strong>${money(subtotal)}</strong></div>
      ${couponDiscount ? `<div><span style="color:var(--green)">Coupon (${escapeHTML(couponCode)})</span><strong style="color:var(--green)">−${money(couponDiscount)}</strong></div>` : ''}
      ${t.coinsUsed ? `<div><span style="color:#b45309">SuperCoins Redeemed (${t.coinsUsed} 🪙)</span><strong style="color:#b45309">−${money(t.coinsUsed)}</strong></div>` : ''}
      <div><span>Express Delivery</span><strong>${t.shipping ? money(t.shipping) : 'FREE'}</strong></div>
      ${t.walletUsed > 0 ? `<div><span style="color:#15803d">SHOPNEX Wallet Applied 💳</span><strong style="color:#15803d">−${money(t.walletUsed)}</strong></div>` : ''}
      <div><span>${t.walletUsed > 0 ? 'Remaining Payable' : 'Total Payable'}</span><strong>${money(t.total)}</strong></div>
    `;
  }
  refreshSummary();

  $('#redeem-coins-toggle')?.addEventListener('change', (e) => {
    useCoins = Boolean(e.target.checked);
    refreshSummary();
  });
  $('#use-cash-wallet-toggle')?.addEventListener('change', (e) => {
    useCashWallet = Boolean(e.target.checked);
    refreshSummary();
  });
  $('#checkout-gps-btn')?.addEventListener('click', () => {
    if (!navigator.geolocation) return showToast('Browser GPS unavailable on this device.');
    const btn = $('#checkout-gps-btn');
    const st = $('#checkout-gps-status');
    btn.disabled = true;
    btn.textContent = 'Detecting GPS...';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        checkoutLat = Number(pos.coords.latitude.toFixed(6));
        checkoutLng = Number(pos.coords.longitude.toFixed(6));
        checkoutGpsLabel = `Live Checkout GPS (${checkoutLat.toFixed(4)}, ${checkoutLng.toFixed(4)})`;
        if (st) st.textContent = `✓ Attached exact GPS (${checkoutLat.toFixed(4)}, ${checkoutLng.toFixed(4)})`;
        btn.textContent = '✓ GPS Attached';
        btn.disabled = false;
        showToast('📍 Exact GPS attached for your Delivery Partner!');
      },
      () => {
        btn.disabled = false;
        btn.textContent = '📡 Retry Current GPS';
        showToast('Location permission denied — you can share or pin location after placing order.');
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  $('#checkout-rx-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const st = $('#checkout-rx-status');
    try {
      prescriptionImg = await compressProductPhotoFile(file);
      if (st) { st.textContent = '✓ Prescription attached'; st.style.color = '#15803d'; }
      showToast('℞ Prescription attached!');
    } catch (err) {
      if (st) { st.textContent = err.message; st.style.color = '#dc2626'; }
    }
  });
  $('#apply-coupon').addEventListener('click', async () => {
    const raw = $('#coupon-input').value.trim().toUpperCase();
    const fest = state.paymentConfig?.festival;
    if (fest && fest.festivalId !== 'default' && fest.couponCode && raw === fest.couponCode.toUpperCase() && Number(fest.discountPct) > 0) {
      couponCode = raw;
      couponDiscount = Math.min(Math.round(subtotal * (Number(fest.discountPct) / 100)), Number(fest.maxDiscount || 2000));
      showToast(`${fest.emoji || '🎉'} ${raw} applied! ${fest.discountPct}% saved!`);
    }
    else if (raw.startsWith('REF20-')) {
      try {
        const chk = await api(`/api/coupons/validate?code=${encodeURIComponent(raw)}&subtotal=${subtotal}`);
        couponCode = chk.code;
        couponDiscount = chk.discount;
        showToast(`🎁 Referral Coupon ${raw} applied! 20% saved!`);
      } catch (err) {
        couponCode = ''; couponDiscount = 0;
        showToast(err.message);
      }
    }
    else if (raw === 'SHOPNEX10') { couponCode = raw; couponDiscount = Math.min(Math.round(subtotal * 0.1), 1500); showToast('SHOPNEX10 applied! 10% saved ✦'); }
    else if (raw === 'FLIP3D' && subtotal >= 1500) { couponCode = raw; couponDiscount = 250; showToast('FLIP3D applied! ₹250 saved ✦'); }
    else if (raw === 'WELCOME50' && subtotal >= 500) { couponCode = raw; couponDiscount = 50; showToast('WELCOME50 applied! ₹50 saved ✦'); }
    else { couponCode = ''; couponDiscount = 0; showToast(fest?.couponCode ? `Try ${fest.couponCode}, SHOPNEX10, or FLIP3D.` : 'Try SHOPNEX10, FLIP3D (min ₹1500), or WELCOME50.'); }
    refreshSummary();
  });

  async function finalizeOrderPlacement({ address, paymentMethod, paymentRef = '' }, triggerBtn) {
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Confirming order...';
    }
    const t = calcTotals();
    const result = await api('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        address,
        paymentMethod,
        paymentRef,
        couponCode,
        redeemCoins: t.coinsUsed,
        useWallet: t.walletUsed,
        ...(prescriptionImg ? { prescriptionImg } : {}),
        ...(Number.isFinite(checkoutLat) && Number.isFinite(checkoutLng) ? { customerLat: checkoutLat, customerLng: checkoutLng, customerLocLabel: checkoutGpsLabel } : {}),
        items: rows.map(row => ({ id: row.product.id, quantity: row.quantity, variant: state.cartVariants[row.product.id] || '' })),
      }),
    });
    state.cart = {};
    persistCart();
    if (typeof result.walletBalance === 'number') syncWallet(result.walletBalance);
    if (typeof result.superCoins === 'number') {
      if (state.user) state.user.superCoins = result.superCoins;
      syncCoins(result.superCoins);
    } else {
      addCoins(25 - (result.coinsUsed || 0));
    }
    showOrderSuccessModal(result);
  }

  $('#checkout-form').addEventListener('submit', async event => {
    event.preventDefault();
    const errEl = $('#checkout-error');
    errEl.textContent = '';
    if (needsRx && !prescriptionImg) {
      errEl.textContent = '℞ Please upload your doctor prescription photo before placing an Rx medicine order.';
      return;
    }
    const formData = Object.fromEntries(new FormData(event.currentTarget).entries());
    const address = { name: formData.name, phone: formData.phone, line1: formData.line1, city: formData.city, state: formData.state, pincode: formData.pincode };
    const totals = calcTotals();
    const paymentMethod = totals.total <= 0 ? 'WALLET' : String(formData.paymentMethod || 'COD').toUpperCase();

    if (paymentMethod === 'COD' || paymentMethod === 'WALLET') {
      const btn = $('#checkout-form button[type="submit"]');
      try { await finalizeOrderPlacement({ address, paymentMethod }, btn); }
      catch (err) { errEl.textContent = err.message; btn.disabled = false; refreshSummary(); }
      return;
    }

    await openPaymentGatewayModal({
      address,
      paymentMethod,
      totals,
      onBack: () => openCheckout(rows, subtotal),
      onConfirmed: (paymentRef, btn) => finalizeOrderPlacement({ address, paymentMethod, paymentRef }, btn),
    });
  });
}

async function openPaymentGatewayModal({ address, paymentMethod, totals, onBack, onConfirmed }) {
  let payCfg = { upiId: 'shopnex@ybl', merchantName: 'SHOPNEX Commerce' };
  try { payCfg = await api('/api/payment-config'); } catch {}

  const cleanName = String(payCfg.merchantName || 'SHOPNEX').slice(0, 22);
  const txnNote = `SHOPNEX-${Date.now().toString().slice(-5)}`;
  const upiUri = `upi://pay?pa=${encodeURIComponent(payCfg.upiId)}&pn=${encodeURIComponent(cleanName)}&am=${totals.total}&cu=INR&tn=${encodeURIComponent(txnNote)}`;
  let qrSvg = '';
  if (paymentMethod === 'UPI') {
    try { qrSvg = renderQrSvg(upiUri, 200); } catch {}
  }

  const bodyHtml = paymentMethod === 'UPI' ? `
    <div class="upi-gw-card">
      <div class="upi-gw-top">
        <div>
          <small>PAYABLE AMOUNT</small>
          <strong>${money(totals.total)}</strong>
        </div>
        <span class="status-pill" id="upi-timer-pill" style="background:#fff4d9;color:#9a5b00">⏳ 05:00</span>
      </div>
      <div class="upi-qr-wrap">
        <div class="upi-qr-box">${qrSvg || '<div style="padding:20px">QR Unavailable</div>'}</div>
        <div class="upi-qr-meta">
          <div style="font-size:11px;font-weight:800;color:var(--blue)">SCAN WITH ANY UPI APP</div>
          <div style="font-size:11px;color:var(--muted);margin-top:3px">GPay · PhonePe · Paytm · BHIM</div>
          <div class="upi-id-pill">
            <span>UPI ID: <strong>${escapeHTML(payCfg.upiId)}</strong></span>
            <button type="button" id="gw-copy-upi">Copy</button>
          </div>
          <a class="button button-blue" href="${escapeHTML(upiUri)}" style="min-height:34px;font-size:11px;margin-top:8px;width:100%">📱 Open GPay / PhonePe App ↗</a>
        </div>
      </div>
      <form class="form-stack" id="gw-verify-form" style="margin-top:12px">
        <div class="form-field">
          <label for="gw-utr-input">Enter 12-Digit UPI Reference / UTR Number (After Paying)</label>
          <div class="coupon-row">
            <input id="gw-utr-input" required minlength="6" maxlength="32" placeholder="e.g. 412598763210" inputmode="numeric" />
            <button type="button" class="button button-outline" id="gw-demo-utr" style="min-height:40px;font-size:11px" title="Generate test UTR for local demo">⚡ Test UTR</button>
          </div>
        </div>
        <div class="form-error" id="gw-error"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="button button-outline" id="gw-back-btn">← Change Method</button>
          <button type="submit" class="button button-orange" style="flex:1" id="gw-pay-btn">✓ Verify UPI Payment &amp; Place Order →</button>
        </div>
      </form>
    </div>
  ` : paymentMethod === 'CARD' ? `
    <div class="upi-gw-card">
      <div class="upi-gw-top">
        <div><small>CARD PAYMENT GATEWAY</small><strong>${money(totals.total)}</strong></div>
        <span class="status-pill" id="card-brand-pill">💳 VISA / RUPAY / MC</span>
      </div>
      <form class="form-stack" id="gw-verify-form" style="margin-top:12px">
        <div class="form-field">
          <label for="gw-card-num">Card Number</label>
          <input id="gw-card-num" required maxlength="19" inputmode="numeric" placeholder="4532 xxxx xxxx 8812" />
        </div>
        <div class="form-grid">
          <div class="form-field"><label for="gw-card-exp">Expiry (MM/YY)</label><input id="gw-card-exp" required maxlength="5" placeholder="08/29" /></div>
          <div class="form-field"><label for="gw-card-cvv">CVV</label><input id="gw-card-cvv" required type="password" maxlength="4" inputmode="numeric" placeholder="•••" /></div>
        </div>
        <div class="form-field">
          <label for="gw-card-name">Cardholder Name</label>
          <input id="gw-card-name" required maxlength="80" value="${escapeHTML(address.name)}" />
        </div>
        <div class="form-error" id="gw-error"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="button button-outline" id="gw-back-btn">← Back</button>
          <button type="submit" class="button button-orange" style="flex:1" id="gw-pay-btn">🔒 Pay ${money(totals.total)} Securely →</button>
        </div>
      </form>
    </div>
  ` : `
    <div class="upi-gw-card">
      <div class="upi-gw-top">
        <div><small>NET BANKING GATEWAY</small><strong>${money(totals.total)}</strong></div>
        <span class="status-pill">🏦 Instant Bank Transfer</span>
      </div>
      <form class="form-stack" id="gw-verify-form" style="margin-top:12px">
        <div class="form-field">
          <label for="gw-bank-sel">Select Your Bank</label>
          <select id="gw-bank-sel">
            <option value="SBI">State Bank of India (SBI)</option>
            <option value="HDFC">HDFC Bank</option>
            <option value="ICICI">ICICI Bank</option>
            <option value="AXIS">Axis Bank</option>
            <option value="KOTAK">Kotak Mahindra Bank</option>
          </select>
        </div>
        <div class="form-error" id="gw-error"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="button button-outline" id="gw-back-btn">← Back</button>
          <button type="submit" class="button button-orange" style="flex:1" id="gw-pay-btn">🏦 Authorize &amp; Pay ${money(totals.total)} →</button>
        </div>
      </form>
    </div>
  `;

  showOverlay(`
    <section class="modal" role="dialog" aria-modal="true" aria-label="SHOPNEX Payment Gateway">
      <div class="modal-head">
        <div><div class="modal-kicker">SHOPNEX PAY GATEWAY · 256-BIT VERIFIED</div><h2>Complete ${escapeHTML(paymentMethod)} Payment</h2></div>
        <button class="close-button" aria-label="Close">×</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </section>
  `, true);

  let gwTimer = null;
  if (paymentMethod === 'UPI') {
    let sec = 300;
    gwTimer = setInterval(() => {
      const pill = $('#upi-timer-pill');
      if (!pill) { clearInterval(gwTimer); return; }
      sec = Math.max(0, sec - 1);
      pill.textContent = `⏳ ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    }, 1000);
    $('#gw-copy-upi')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(payCfg.upiId); showToast(`UPI ID copied: ${payCfg.upiId}`); }
      catch { showToast(`UPI ID: ${payCfg.upiId}`); }
    });
    $('#gw-demo-utr')?.addEventListener('click', () => {
      const utr = `${Date.now().toString().slice(-8)}${Math.floor(1000 + Math.random() * 9000)}`;
      $('#gw-utr-input').value = utr;
    });
  } else if (paymentMethod === 'CARD') {
    $('#gw-card-num')?.addEventListener('input', (e) => {
      const digits = e.target.value.replace(/\D/g, '').slice(0, 16);
      e.target.value = digits.replace(/(\d{4})(?=\d)/g, '$1 ');
      const pill = $('#card-brand-pill');
      if (pill) pill.textContent = digits.startsWith('4') ? '💳 VISA' : digits.startsWith('5') ? '💳 MASTERCARD' : digits.startsWith('6') ? '💳 RUPAY' : '💳 CARD';
    });
    $('#gw-card-exp')?.addEventListener('input', (e) => {
      const d = e.target.value.replace(/\D/g, '').slice(0, 4);
      e.target.value = d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
    });
  }

  $('#gw-back-btn')?.addEventListener('click', () => {
    if (gwTimer) clearInterval(gwTimer);
    onBack();
  });

  $('#gw-verify-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#gw-error');
    const btn = $('#gw-pay-btn');
    errEl.textContent = '';
    let paymentRef = '';
    if (paymentMethod === 'UPI') {
      paymentRef = $('#gw-utr-input').value.trim();
      if (paymentRef.length < 6) { errEl.textContent = 'Enter a valid UPI Reference / UTR number (min 6 chars).'; return; }
    } else if (paymentMethod === 'CARD') {
      const digits = $('#gw-card-num').value.replace(/\D/g, '');
      const exp = $('#gw-card-exp').value.trim();
      const cvv = $('#gw-card-cvv').value.trim();
      if (digits.length < 13 || !/^\d{2}\/\d{2}$/.test(exp) || cvv.length < 3) {
        errEl.textContent = 'Enter valid Card Number, Expiry (MM/YY), and CVV.';
        return;
      }
      paymentRef = `CARD-${digits.slice(-4)}-${Date.now().toString().slice(-6)}`;
    } else {
      const bank = $('#gw-bank-sel')?.value || 'SBI';
      paymentRef = `NB-${bank}-${Date.now().toString().slice(-7)}`;
    }
    try {
      if (gwTimer) clearInterval(gwTimer);
      await onConfirmed(paymentRef, btn);
    } catch (err) {
      errEl.textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Retry Verification →';
    }
  });
}

function showOrderSuccessModal(result) {
  showOverlay(`<section class="modal" role="dialog" aria-modal="true"><div class="modal-head"><div class="modal-kicker">ORDER CONFIRMED</div><button class="close-button" aria-label="Close">×</button></div><div class="modal-body"><div class="success-box"><div class="success-mark">✓</div><h2>Order #${result.order.id} Confirmed!</h2><p>Method: <strong>${escapeHTML(result.order.payment_method)}</strong> (${escapeHTML(result.order.payment_status || 'COD')}) · Order Total <strong>${money(result.order.total)}</strong>${result.walletUsed ? `<br/><span style="color:#15803d;font-weight:700">💳 ${money(result.walletUsed)} Paid from SHOPNEX Wallet</span>` : ''}${result.order.payment_ref ? `<br/><small style="color:var(--muted)">Txn Ref: ${escapeHTML(result.order.payment_ref)}</small>` : ''}${result.coinsUsed ? `<br/><span style="color:#b45309;font-weight:700">🪙 ${result.coinsUsed} SuperCoins Redeemed (−${money(result.coinsDiscount)})</span>` : ''}<br />You earned <strong>+25 SuperCoins 🪙</strong>!${result.orderEmailSent ? '<br /><span style="color:var(--green);font-weight:700">📧 Confirmation email sent to your Gmail!</span>' : ''}</p><div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:16px"><button class="button button-lime" id="done-order">Continue Shopping →</button><button class="button button-blue" id="invoice-order-btn">🧾 Download / Print Invoice</button><button class="button button-outline" id="track-live-btn">📍 Track Live Map</button><button class="button button-outline" id="track-order-btn">My Orders</button></div></div></div></section>`, true);
  $('#done-order').addEventListener('click', () => { closeOverlay(); loadProducts(); });
  $('#invoice-order-btn').addEventListener('click', () => openInvoiceModal(result.order.id));
  $('#track-live-btn').addEventListener('click', () => openLiveTracker(result.order.id));
  $('#track-order-btn').addEventListener('click', () => openDashboard(myOrdersTab()));
}

async function openInvoiceModal(orderId) {
  showOverlay(`
    <section class="modal wide invoice-modal" role="dialog" aria-modal="true" aria-label="Tax Invoice">
      <div class="modal-head no-print">
        <div><div class="modal-kicker">GST TAX INVOICE &amp; RECEIPT</div><h2>Order #${orderId} Invoice</h2></div>
        <div style="display:flex;gap:8px;align-items:center">
          <button class="button button-blue" id="print-invoice-btn" style="min-height:34px;padding:0 14px;font-size:11.5px">🖨️ Save PDF / Print</button>
          <button class="close-button" aria-label="Close">×</button>
        </div>
      </div>
      <div class="modal-body" id="invoice-mount">
        <div class="dash-empty">Generating Tax Invoice...</div>
      </div>
    </section>
  `, true);

  try {
    const inv = await api(`/api/orders/${orderId}/invoice`);
    const o = inv.order;
    const c = inv.customer;
    const a = c.address || {};
    const mount = $('#invoice-mount');
    if (!mount) return;
    mount.innerHTML = `
      <div class="invoice-sheet" id="printable-invoice">
        <div class="inv-header">
          <div>
            <div class="inv-brand">shopnex<span>.</span></div>
            <div style="font-size:11px;color:#475569;margin-top:4px">${escapeHTML(inv.merchant.name)}<br/>GSTIN: <strong>${escapeHTML(inv.merchant.gstin)}</strong> · UPI: ${escapeHTML(inv.merchant.upiId)}</div>
          </div>
          <div style="text-align:right">
            <div class="inv-badge">TAX INVOICE</div>
            <div style="font-size:11.5px;margin-top:5px"><strong>${escapeHTML(inv.invoiceNumber)}</strong></div>
            <div style="font-size:11px;color:#475569">Order #${o.id} · ${formatDate(o.createdAt)}</div>
          </div>
        </div>
        <div class="inv-meta-grid">
          <div class="inv-box">
            <small>BILLED &amp; DELIVERED TO</small>
            <strong>${escapeHTML(c.name)}</strong>
            <div>${escapeHTML([a.line1, a.city, a.state, a.pincode].filter(Boolean).join(', '))}</div>
            <div>${c.phone ? `Phone: ${escapeHTML(c.phone)}` : ''}${c.email ? ` · ${escapeHTML(c.email)}` : ''}</div>
          </div>
          <div class="inv-box">
            <small>PAYMENT DETAILS</small>
            <strong>${escapeHTML(o.paymentMethod)} — ${escapeHTML(o.paymentStatus)}</strong>
            ${o.paymentRef ? `<div>Txn / UTR Ref: <code>${escapeHTML(o.paymentRef)}</code></div>` : '<div>Payable on Delivery</div>'}
            <div>Order Status: <strong>${escapeHTML(o.status)}</strong></div>
          </div>
        </div>
        <table class="inv-table">
          <thead><tr><th>#</th><th>Product</th><th>PID</th><th>Qty</th><th>Unit Price</th><th>Amount</th></tr></thead>
          <tbody>
            ${inv.items.map((it, i) => `
              <tr>
                <td>${i + 1}</td>
                <td><strong>${escapeHTML(it.title)}</strong></td>
                <td>#${it.product_id}</td>
                <td>${it.quantity}</td>
                <td>${money(it.price)}</td>
                <td><strong>${money(Number(it.price) * Number(it.quantity))}</strong></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
        <div class="inv-totals">
          <div><span>Items Subtotal</span><span>${money(o.subtotal)}</span></div>
          ${o.discount - o.coinsDiscount > 0 ? `<div><span>Coupon Discount${o.couponCode ? ` (${escapeHTML(o.couponCode)})` : ''}</span><span style="color:var(--green)">−${money(o.discount - o.coinsDiscount)}</span></div>` : ''}
          ${o.coinsDiscount > 0 ? `<div><span>SuperCoins Redeemed (${o.coinsUsed} 🪙)</span><span style="color:#b45309">−${money(o.coinsDiscount)}</span></div>` : ''}
          <div><span>Shipping Charges</span><span>${o.shipping ? money(o.shipping) : 'FREE'}</span></div>
          ${o.walletUsed > 0 ? `<div><span>SHOPNEX Wallet Applied 💳</span><span style="color:#15803d">−${money(o.walletUsed)}</span></div>` : ''}
          ${o.refundAmount > 0 ? `<div><span>Refund Credited to Wallet</span><span style="color:#15803d">✓ ${money(o.refundAmount)}</span></div>` : ''}
          <div class="inv-grand"><strong>Grand Total (Incl. GST)</strong><strong>${money(o.total)}</strong></div>
        </div>
        <div class="inv-footer">
          <span>Computer-generated GST invoice · 7-Day Easy Return &amp; Replacement</span>
          <button type="button" class="button button-outline no-print" id="inv-back-orders" style="min-height:32px;font-size:11px">← My Orders</button>
        </div>
      </div>
    `;
    $('#print-invoice-btn')?.addEventListener('click', () => window.print());
    $('#inv-back-orders')?.addEventListener('click', () => openDashboard(myOrdersTab()));
  } catch (err) {
    const mount = $('#invoice-mount');
    if (mount) mount.innerHTML = `<div class="dash-empty">${escapeHTML(err.message)}</div>`;
  }
}

// Stunning Split-Screen Gmail OTP / Login / Signup Experience
function openAuth(initialTab = 'otp') {
  const tab = ['login', 'register', 'otp'].includes(initialTab) ? initialTab : 'otp';
  const titles = {
    otp: ['Gmail OTP Login', 'Enter your Gmail to get a 6-digit OTP — works for both existing & new customers!'],
    login: ['Password Login', 'Get access to your Orders, Wishlist, 3D Saved Picks & SuperCoins.'],
    register: ["Looks like you're new here!", 'Create your SHOPNEX account in seconds and unlock Plus rewards.'],
  };

  showOverlay(`
    <section class="modal auth-wide" role="dialog" aria-modal="true" aria-label="SHOPNEX Account Login">
      <div class="auth-brand-pane">
        <div>
          <span class="auth-brand-badge"><img src="/favicon.svg?v=20261219-logo2" alt="" style="width:15px;height:15px;border-radius:4px;vertical-align:middle;margin-right:4px" /> SHOPNEX PLUS</span>
          <h2>${titles[tab][0]}</h2>
          <p>${titles[tab][1]}</p>
          <div class="auth-3d-orb-card">
            <div id="auth-3d-canvas" style="width:100%;height:100%"></div>
            <span class="auth-3d-tag">◈ INTERACTIVE 3D ACCESS</span>
          </div>
        </div>
        <ul class="auth-perks">
          <li><span>⚡</span> 1-Click Buy Now &amp; Live Order Tracking</li>
          <li><span>🪙</span> Earn SuperCoins on every verified review &amp; order</li>
          <li><span>🛡️</span> 100% Buyer Protection &amp; 7-Day Replacement</li>
        </ul>
      </div>

      <div class="auth-form-pane">
        <div class="auth-form-top">
          <div class="auth-head-brand">
            <div class="auth-head-logo"><img src="/favicon.svg?v=20261219-logo2" alt="SHOPNEX" /></div>
            <div>
              <span class="auth-head-kicker">WELCOME TO SHOPNEX</span>
              <h2 class="auth-head-title">${tab === 'register' ? 'Create Account' : tab === 'otp' ? 'Login with Gmail OTP' : 'Sign In'}</h2>
              <p class="auth-head-sub">${tab === 'otp' ? 'Fast, passwordless 6-digit sign in' : tab === 'register' ? 'Join SHOPNEX Plus in seconds' : 'Access your orders &amp; saved 3D items'}</p>
            </div>
          </div>
          <button class="close-button" aria-label="Close">×</button>
        </div>

        <div class="auth-tabs">
          <button class="${tab === 'otp' ? 'active' : ''}" data-auth-tab="otp">✉️ Gmail OTP</button>
          <button class="${tab === 'login' ? 'active' : ''}" data-auth-tab="login">🔑 Password</button>
          <button class="${tab === 'register' ? 'active' : ''}" data-auth-tab="register">✨ New User</button>
        </div>

        ${tab === 'otp' ? `
          <div class="otp-panel-card">
            <div id="otp-step-email">
              <div class="otp-stepper">
                <span class="otp-step-pill active">1. Enter Gmail</span>
                <span class="otp-step-line"></span>
                <span class="otp-step-pill">2. Verify Code</span>
              </div>
              <form class="form-stack" id="otp-request-form">
                <div class="form-field">
                  <label for="otp-email">Customer Gmail / Email Address</label>
                  <div class="otp-email-shell">
                    <span>✉️</span>
                    <input id="otp-email" type="email" required placeholder="yourname@gmail.com" autocomplete="email" />
                  </div>
                  <div class="otp-quick-chips">
                    <button type="button" data-email-suffix="@gmail.com">+ @gmail.com</button>
                    <button type="button" data-email-suffix="@yahoo.com">+ @yahoo.com</button>
                  </div>
                </div>
                <div class="form-error" id="otp-req-error"></div>
                <button class="button button-gradient-blue full-button" id="send-otp-btn" type="submit">Get 6-Digit Gmail OTP →</button>
              </form>
              <div class="otp-trust-note">🔒 5-min encrypted OTP · Auto-creates account for new shoppers</div>
            </div>

            <div id="otp-step-verify" hidden>
              <div class="otp-stepper">
                <span class="otp-step-pill done">✓ Gmail Entered</span>
                <span class="otp-step-line"></span>
                <span class="otp-step-pill active">2. Verify Code</span>
              </div>
              <div class="otp-sent-card">
                <div>
                  <small>6-DIGIT OTP SENT TO</small>
                  <strong id="otp-target-email"></strong>
                </div>
                <button type="button" class="otp-edit-btn" id="otp-change-email">✎ Edit</button>
              </div>
              <form class="form-stack" id="otp-verify-form" style="margin-top:10px;gap:9px">
                <div class="form-field">
                  <label>Enter 6-Digit Verification Code</label>
                  <div class="otp-grid" id="otp-boxes">
                    ${Array.from({ length: 6 }, (_, i) => `<input size="1" maxlength="1" inputmode="numeric" autocomplete="${i === 0 ? 'one-time-code' : 'off'}" data-otp-idx="${i}" required />`).join('')}
                  </div>
                  <small id="otp-hint" style="font-size:10.5px;font-weight:700;line-height:1.35;margin-top:2px"></small>
                </div>
                <div class="form-field" id="otp-new-name-wrap" hidden>
                  <label for="otp-new-name">Your Name (New Customer)</label>
                  <input id="otp-new-name" maxlength="100" placeholder="Enter your full name" style="height:36px" />
                </div>
                <div class="otp-resend-row">
                  <span>Check Inbox, Updates, or Spam</span>
                  <button type="button" class="otp-resend-btn" id="otp-resend-btn" disabled>Resend in 30s</button>
                </div>
                <div class="form-error" id="auth-error"></div>
                <button class="button button-orange full-button" id="verify-otp-submit" type="submit" style="height:40px">✓ Verify &amp; Sign In →</button>
              </form>
            </div>
          </div>
        ` : `
          <form class="form-stack" id="auth-form">
            ${tab === 'register' ? `
              <div class="form-field">
                <label for="auth-name">Full Name</label>
                <input id="auth-name" name="name" required maxlength="100" placeholder="Enter your full name" />
              </div>` : ''}
            <div class="form-field">
              <label for="auth-email">Email Address</label>
              <input id="auth-email" name="email" required type="email" autocomplete="email" placeholder="you@example.com" />
            </div>
            <div class="form-field">
              <label for="auth-password">Password</label>
              <div class="password-wrap">
                <input id="auth-password" name="password" required type="password" autocomplete="${tab === 'login' ? 'current-password' : 'new-password'}" minlength="8" placeholder="At least 8 characters" />
                <button type="button" class="eye-toggle" id="toggle-pass-eye" aria-label="Show password">👁</button>
              </div>
              ${tab === 'register' ? '<div class="strength-meter"><i id="strength-bar"></i></div>' : ''}
            </div>
            <div class="form-error" id="auth-error"></div>
            <button class="button button-orange full-button" type="submit">${tab === 'login' ? 'LOGIN TO SHOPNEX' : 'CREATE ACCOUNT'} →</button>
          </form>
        `}
      </div>
    </section>
  `, true);

  const authCanvas = $('#auth-3d-canvas');
  if (authCanvas) authViewer = mount3DViewer(authCanvas, { modelType: 'watch', primaryColor: '#d9fb61', autoRotate: true, initialZoom: 3.7 });

  $$('[data-auth-tab]').forEach(btn => btn.addEventListener('click', () => openAuth(btn.dataset.authTab)));

  $('#toggle-pass-eye')?.addEventListener('click', () => {
    const input = $('#auth-password');
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  if (tab === 'register') {
    $('#auth-password')?.addEventListener('input', (e) => {
      const val = e.target.value;
      const bar = $('#strength-bar');
      const score = (val.length >= 8) + (/[A-Z]/.test(val)) + (/\d/.test(val)) + (/[^A-Za-z0-9]/.test(val));
      const widths = ['10%', '35%', '60%', '85%', '100%'];
      const colors = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1b5e20'];
      bar.style.width = val ? widths[score] : '0%';
      bar.style.background = colors[score];
    });
  }

  $('#auth-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('#auth-form button[type="submit"]');
    button.disabled = true;
    const body = Object.fromEntries(new FormData(e.currentTarget).entries());
    const refCode = localStorage.getItem('shopnex-ref') || '';
    if (tab === 'register' && refCode) body.referralCode = refCode;
    try {
      const result = await api(`/api/auth/${tab}`, { method: 'POST', body: JSON.stringify(body) });
      if (tab === 'register') localStorage.removeItem('shopnex-ref');
      setSession(result.token, result.user);
      closeOverlay();
      showToast(`Welcome to SHOPNEX, ${result.user.name.split(' ')[0]} ✦`);
      if (result.user.role === 'delivery') openDashboard('orders');
    } catch (err) {
      $('#auth-error').textContent = err.message;
      button.disabled = false;
    }
  });

  $$('[data-email-suffix]').forEach(btn => btn.addEventListener('click', () => {
    const inp = $('#otp-email');
    const base = inp.value.trim().split('@')[0];
    if (base) inp.value = base + btn.dataset.emailSuffix;
    inp.focus();
  }));

  function startResendCountdown() {
    if (otpCountdownTimer) clearInterval(otpCountdownTimer);
    let secs = 30;
    const resendBtn = $('#otp-resend-btn');
    if (!resendBtn) return;
    resendBtn.disabled = true;
    resendBtn.textContent = `Resend in ${secs}s`;
    otpCountdownTimer = setInterval(() => {
      secs--;
      if (secs <= 0) {
        clearInterval(otpCountdownTimer);
        otpCountdownTimer = null;
        resendBtn.disabled = false;
        resendBtn.textContent = '↻ Resend OTP';
      } else {
        resendBtn.textContent = `Resend in ${secs}s`;
      }
    }, 1000);
  }

  async function requestOtpForEmail(email) {
    const res = await api('/api/auth/otp-request', { method: 'POST', body: JSON.stringify({ email }) });
    $('#otp-step-email').hidden = true;
    $('#otp-step-verify').hidden = false;
    $('#otp-target-email').textContent = email;
    $('#otp-new-name-wrap').hidden = !res.isNewUser;
    $('#auth-error').textContent = '';
    if (res.sentVia !== 'preview') {
      $('#otp-hint').style.color = 'var(--green)';
      $('#otp-hint').textContent = `✓ 6-digit OTP delivered via ${res.sentVia.toUpperCase()}!`;
      showToast('OTP sent to your Gmail inbox ✉️');
    } else {
      $('#otp-hint').style.color = 'var(--blue)';
      $('#otp-hint').textContent = `Preview OTP: ${res.otpPreview} (Configure Brevo / Gmail in /admin for real inbox emails)`;
      showToast(`Preview OTP: ${res.otpPreview}`);
    }
    startResendCountdown();
    $$('#otp-boxes input')[0]?.focus();
  }

  $('#otp-request-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#otp-email').value.trim();
    const btn = $('#send-otp-btn');
    $('#otp-req-error').textContent = '';
    btn.disabled = true;
    btn.textContent = 'Sending 6-Digit OTP...';
    try {
      await requestOtpForEmail(email);
    } catch (err) {
      $('#otp-req-error').textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Get 6-Digit Gmail OTP →';
    }
  });

  $('#otp-change-email')?.addEventListener('click', () => {
    if (otpCountdownTimer) { clearInterval(otpCountdownTimer); otpCountdownTimer = null; }
    $('#otp-step-verify').hidden = true;
    $('#otp-step-email').hidden = false;
    $('#otp-email')?.focus();
  });

  $('#otp-resend-btn')?.addEventListener('click', async () => {
    const email = $('#otp-email').value.trim();
    try { await requestOtpForEmail(email); }
    catch (err) { $('#auth-error').textContent = err.message; }
  });

  const otpInputs = $$('#otp-boxes input');
  otpInputs.forEach((inp, idx) => {
    inp.addEventListener('input', () => {
      inp.value = inp.value.replace(/\D/g, '').slice(0, 1);
      inp.classList.toggle('filled', Boolean(inp.value));
      if (inp.value && idx < 5) otpInputs[idx + 1].focus();
    });
    inp.addEventListener('paste', (e) => {
      const digits = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 6);
      if (!digits) return;
      e.preventDefault();
      otpInputs.forEach((box, i) => {
        box.value = digits[i] || '';
        box.classList.toggle('filled', Boolean(box.value));
      });
      otpInputs[Math.min(5, digits.length - 1)]?.focus();
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !inp.value && idx > 0) otpInputs[idx - 1].focus();
    });
  });

  $('#otp-verify-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#otp-email').value.trim();
    const otp = otpInputs.map(i => i.value).join('');
    const name = $('#otp-new-name')?.value.trim() || '';
    const vbtn = $('#verify-otp-submit');
    vbtn.disabled = true;
    vbtn.textContent = 'Verifying...';
    try {
      const referralCode = localStorage.getItem('shopnex-ref') || '';
      const result = await api('/api/auth/otp-verify', { method: 'POST', body: JSON.stringify({ email, otp, name, referralCode }) });
      if (result.isNewUser) localStorage.removeItem('shopnex-ref');
      setSession(result.token, result.user);
      closeOverlay();
      showToast(result.isNewUser ? `Account created! Welcome, ${result.user.name.split(' ')[0]} ✦` : `Verified! Welcome back, ${result.user.name.split(' ')[0]} ✦`);
    } catch (err) {
      $('#auth-error').textContent = err.message;
      vbtn.disabled = false;
      vbtn.textContent = '✓ Verify & Sign In →';
    }
  });
}

function openAccount() {
  if (!state.user) return openAuth('login');
  const user = state.user;
  const isDelivery = user.role === 'delivery';
  const isStaff = ['seller', 'manager', 'admin', 'delivery'].includes(user.role);
  showOverlay(`<aside class="panel" role="dialog" aria-modal="true" aria-label="Your account"><div class="panel-head"><h2>My Account</h2><button class="close-button" aria-label="Close">×</button></div><div class="panel-body"><div style="display:flex;align-items:center;gap:12px;padding:9px 0 16px;border-bottom:1px solid var(--line)">${userAvatarHTML(user, 48)}<div style="min-width:0"><strong style="font-size:13.5px;display:block">${escapeHTML(user.name)}</strong><div style="font-size:11px;color:var(--muted);margin-top:2px;word-break:break-all">${escapeHTML(user.email)} · ${roleNames[user.role]}</div>${user.phone ? `<div style="font-size:11px;color:var(--blue);margin-top:2px;font-weight:700">📞 ${escapeHTML(user.phone)}</div>` : ''}</div></div><div style="display:grid;gap:10px;padding-top:16px">${user.role === 'admin' ? '<a class="button button-lime" href="/admin" style="justify-content:space-between">🛡️ Open Dedicated Admin Panel <span>↗</span></a>' : ''}<button class="button button-lime" id="account-my-orders" style="justify-content:space-between">🛍️ My Orders &amp; Live Tracking <span>→</span></button><button class="button button-outline" id="account-refer" style="justify-content:space-between;border-color:#22c55e;color:#15803d;font-weight:800">🎁 Refer &amp; Earn 20% OFF <span>→</span></button>${isDelivery ? `<button class="button button-outline" id="account-orders" style="justify-content:space-between">🚚 Delivery Orders &amp; Live Location <span>→</span></button>` : ''}<button class="button button-outline" id="account-support" style="justify-content:space-between">${['manager', 'admin'].includes(user.role) ? '🎧 Customer Support Inbox' : '🎧 Customer Support (Admin & Manager)'} <span>→</span></button><button class="button button-outline" id="account-edit-profile" style="justify-content:space-between">✏️ Edit Profile (Photo, Name, Gmail, Address) <span>→</span></button>${isStaff ? `<button class="button button-outline" id="account-dashboard" style="justify-content:space-between">${isDelivery ? '🚚 Open Delivery Partner Hub' : '🎛️ Open Studio Workspace'} <span>→</span></button>` : ''}<button class="button button-outline" id="sign-out" style="justify-content:space-between;color:#c62828">Sign Out <span>↗</span></button></div></div></aside>`, false);
  $('#account-my-orders').addEventListener('click', () => openDashboard(myOrdersTab()));
  $('#account-refer')?.addEventListener('click', () => openDashboard('refer'));
  $('#account-orders')?.addEventListener('click', () => openDashboard('orders'));
  $('#account-support')?.addEventListener('click', () => openDashboard('support'));
  $('#account-edit-profile').addEventListener('click', () => openDashboard('account'));
  $('#account-dashboard')?.addEventListener('click', () => openDashboard('overview'));
  $('#sign-out').addEventListener('click', () => { clearSession(); closeOverlay(); showToast('Signed out.'); });
}

function getAddress(order) {
  try { return JSON.parse(order.address_json || '{}'); } catch { return {}; }
}

function orderStepperHTML(status) {
  if (status === 'CANCELLED') return '<div style="margin-top:8px;font-size:10.5px;color:#c62828;font-weight:700">✕ Order Cancelled (Stock Restored)</div>';
  const steps = ['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'];
  const currentIdx = steps.indexOf(status);
  return `<div class="order-stepper">${steps.map((s, idx) => `<div class="step-node ${idx <= currentIdx ? 'done' : ''}">${idx <= currentIdx ? '✓ ' : ''}${s}</div>`).join('')}</div>`;
}

function buildRouteSvg(t) {
  const minLat = Math.min(t.hubLat, t.destLat, t.dpLat) - 0.012;
  const maxLat = Math.max(t.hubLat, t.destLat, t.dpLat) + 0.012;
  const minLng = Math.min(t.hubLng, t.destLng, t.dpLng) - 0.015;
  const maxLng = Math.max(t.hubLng, t.destLng, t.dpLng) + 0.015;
  const px = (lng) => Math.max(46, Math.min(554, 46 + ((lng - minLng) / Math.max(0.0001, maxLng - minLng)) * 508));
  const py = (lat) => Math.max(38, Math.min(232, 232 - ((lat - minLat) / Math.max(0.0001, maxLat - minLat)) * 194));

  const hx = px(t.hubLng), hy = py(t.hubLat);
  const dx = px(t.destLng), dy = py(t.destLat);
  const rx = px(t.dpLng), ry = py(t.dpLat);

  return `<svg viewBox="0 0 600 270" width="100%" height="100%" aria-label="Live delivery route map">
    <defs>
      <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
        <path d="M 32 0 L 0 0 0 32" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>
      </pattern>
      <linearGradient id="routeGrad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#60a5fa"/><stop offset="100%" stop-color="#d9fb61"/>
      </linearGradient>
    </defs>
    <rect width="600" height="270" fill="url(#grid)"/>
    <path d="M 0 135 Q 200 95 600 165" stroke="rgba(255,255,255,0.08)" stroke-width="14" fill="none"/>
    <path d="M 180 0 Q 250 130 290 270" stroke="rgba(255,255,255,0.07)" stroke-width="10" fill="none"/>
    <line x1="${hx}" y1="${hy}" x2="${dx}" y2="${dy}" stroke="rgba(255,255,255,0.22)" stroke-width="4" stroke-dasharray="7 6"/>
    <line x1="${hx}" y1="${hy}" x2="${rx}" y2="${ry}" stroke="url(#routeGrad)" stroke-width="4.5" stroke-linecap="round"/>

    <g transform="translate(${hx},${hy})">
      <circle r="11" fill="#1e3a8a" stroke="#93c5fd" stroke-width="2"/>
      <text text-anchor="middle" dy="4" font-size="11">🏢</text>
      <text y="24" text-anchor="middle" fill="#cbd5e1" font-size="10" font-weight="700">Hub</text>
    </g>

    <g transform="translate(${dx},${dy})">
      <circle r="12" fill="#14532d" stroke="#86efac" stroke-width="2"/>
      <text text-anchor="middle" dy="4" font-size="11">🏠</text>
      <text y="25" text-anchor="middle" fill="#d9fb61" font-size="10" font-weight="700">Customer</text>
    </g>

    <g transform="translate(${rx},${ry})">
      <circle r="20" fill="rgba(217,251,97,0.22)">
        <animate attributeName="r" values="14;26;14" dur="1.6s" repeatCount="indefinite"/>
        <animate attributeName="opacity" values="0.65;0.1;0.65" dur="1.6s" repeatCount="indefinite"/>
      </circle>
      <circle r="13" fill="#2874f0" stroke="#d9fb61" stroke-width="2.5"/>
      <text text-anchor="middle" dy="4.5" font-size="13">🛵</text>
      <text y="-19" text-anchor="middle" fill="#fff" font-size="10.5" font-weight="800">Delivery Partner</text>
    </g>
  </svg>`;
}

async function openLiveTracker(orderId) {
  showOverlay(`
    <section class="modal wide" role="dialog" aria-modal="true" aria-label="Live order tracking">
      <div class="modal-head">
        <div><div class="modal-kicker">REAL STREET MAP &amp; TWO-WAY LIVE GPS</div><h2>Live Order #${orderId}</h2></div>
        <button class="close-button" aria-label="Close">×</button>
      </div>
      <div class="modal-body" id="live-track-body">
        <div class="dash-empty">Loading real street map &amp; GPS feed...</div>
      </div>
    </section>
  `, true);

  let layoutReady = false;
  let lastRouteKey = '';
  let routePoints = null;
  let routeDistKm = null;

  const formatPing = (val) => {
    const raw = String(val || '');
    const normalized = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  async function syncRoute(t) {
    const rKey = `${Number(t.dpLat).toFixed(4)},${Number(t.dpLng).toFixed(4)}->${Number(t.destLat).toFixed(4)},${Number(t.destLng).toFixed(4)}`;
    if (rKey === lastRouteKey && routePoints) return;
    lastRouteKey = rKey;
    try {
      const route = await api(`/api/orders/${orderId}/route`);
      if (Array.isArray(route.points) && route.points.length >= 2) {
        routePoints = route.points;
        routeDistKm = route.distanceKm ?? t.distanceKm;
        realMapCtrl?.update({ routePoints });
      }
    } catch {}
  }

  async function refreshTrack() {
    try {
      const t = await api(`/api/orders/${orderId}/tracking`);
      const body = $('#live-track-body');
      if (!body) return;
      const isActiveOrder = t.status !== 'DELIVERED' && t.status !== 'CANCELLED';
      const isViewerRiderOrStaff = ['delivery', 'manager', 'admin'].includes(state.user?.role);
      const navUrl = `https://www.google.com/maps/dir/?api=1&destination=${t.destLat},${t.destLng}`;
      const gmap = `https://www.google.com/maps?q=${t.dpLat},${t.dpLng}`;
      const pingTime = formatPing(t.updatedAt);

      if (!layoutReady) {
        layoutReady = true;
        const trackedItems = (t.items || []).map(item => `
          <div class="track-item-chip">
            <img src="${escapeHTML(item.image)}" alt="" referrerpolicy="no-referrer" />
            <div>
              <strong>${escapeHTML(item.title)}</strong>
              <small>Product ID: #${item.product_id} · Qty: ${item.quantity}</small>
            </div>
          </div>
        `).join('');

        body.innerHTML = `
          ${trackedItems ? `<div class="track-items-strip">${trackedItems}</div>` : ''}
          <div class="live-map-card">
            <div class="live-map-header">
              <div class="live-pulse-pill"><span class="live-pulse-dot"></span> <span id="lt-status-label">LIVE · AUTO-UPDATING</span></div>
              <div style="font-size:11.5px;color:#dbe7ff" id="lt-eta-text">Connecting...</div>
            </div>
            <div id="live-real-map" style="padding:8px 8px 0"></div>
            ${isViewerRiderOrStaff ? `
              <div style="display:flex;gap:8px;flex-wrap:wrap;padding:8px 10px 0">
                <a class="button button-lime" id="lt-nav-cust-top" href="${navUrl}" target="_blank" rel="noopener" style="flex:1;min-height:38px;font-size:12px">🧭 Open Google Maps Turn-by-Turn ↗</a>
                <button type="button" class="button button-blue" id="lt-fit-top" style="min-height:38px;padding:0 12px;font-size:11.5px">⌖ Fit Route</button>
              </div>` : ''}
            <div class="live-telemetry-grid" id="lt-telemetry"></div>
          </div>
          ${isActiveOrder ? `
            <div class="live-share-bar">
              <div style="font-size:11.5px;color:#0c4a6e">
                <strong>📡 Real Two-Way Live GPS:</strong>
                <span id="lt-gps-hint">${t.custGpsShared ? `Customer shared live GPS ✓ (${Number(t.destLat).toFixed(4)}, ${Number(t.destLng).toFixed(4)})` : 'Customer can send exact live location or drop a pin on the map above.'}</span>
              </div>
              <div style="display:flex;gap:7px;flex-wrap:wrap">
                <button type="button" class="button button-blue" id="lt-cust-gps-btn" style="min-height:33px;padding:0 12px;font-size:11px">${custGeoWatchId !== null ? '📍 Stop Sharing My GPS' : '📍 Send My Current Location'}</button>
                <button type="button" class="button button-outline" id="lt-pick-pin-btn" style="min-height:33px;padding:0 12px;font-size:11px">📌 Drop Pin on Map</button>
                ${isViewerRiderOrStaff ? `<button type="button" class="button button-lime" id="lt-dp-gps-btn" style="min-height:33px;padding:0 12px;font-size:11px">${geoWatchId !== null ? '📡 Stop Rider GPS' : '📡 Share Rider Live GPS'}</button>` : ''}
                ${isViewerRiderOrStaff ? `<a class="button button-outline" id="lt-nav-cust" href="${navUrl}" target="_blank" rel="noopener" style="min-height:33px;padding:0 12px;font-size:11px">🧭 Navigate to Customer ↗</a>` : ''}
              </div>
            </div>
          ` : ''}
          <div id="lt-alerts-wrap"></div>
          <div id="lt-timeline-wrap"></div>
          <div id="lt-stepper-wrap" style="margin-top:14px"></div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px">
            <span style="font-size:11.5px;color:var(--muted)">Delivering to: <strong>${escapeHTML([t.address?.name, t.address?.line1, t.address?.city, t.address?.pincode].filter(Boolean).join(', '))}</strong></span>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button class="button button-blue" id="track-invoice-btn" style="min-height:34px">🧾 Invoice PDF</button>
              <button class="button button-outline" id="back-to-orders" style="min-height:34px">← Back to Orders</button>
            </div>
          </div>
        `;

        const mapHost = $('#live-real-map', body);
        realMapCtrl = mountRealMap(mapHost, {
          hubLat: t.hubLat, hubLng: t.hubLng, hubLabel: t.hubLabel, showHub: Boolean(t.showHub),
          destLat: t.destLat, destLng: t.destLng, destLabel: t.custLocLabel || 'Customer', custGpsShared: t.custGpsShared,
          dpLat: t.dpLat, dpLng: t.dpLng, dpLabel: t.deliveryPartnerName || 'Delivery Partner',
          onPick: async (lat, lng) => {
            try {
              const res = await api(`/api/orders/${orderId}/customer-location`, {
                method: 'POST',
                body: JSON.stringify({ lat, lng, label: `Pinned on Map (${lat.toFixed(4)}, ${lng.toFixed(4)})` }),
              });
              showToast('🏠 Exact pinned location sent to Delivery Partner!');
              lastRouteKey = '';
              await refreshTrack();
              if (res.destLat) realMapCtrl?.focusPoint(res.destLat, res.destLng, 15);
            } catch (err) { showToast(err.message); }
          },
        });

        $('#lt-pick-pin-btn', body)?.addEventListener('click', () => {
          realMapCtrl?.setPickMode(true);
          showToast('📌 Map par zoom karke apne exact ghar / gate par tap karein!');
        });
        $('#lt-fit-top', body)?.addEventListener('click', () => realMapCtrl?.fitBounds(true));

        $('#lt-cust-gps-btn', body)?.addEventListener('click', () => {
          const btn = $('#lt-cust-gps-btn', body);
          if (!navigator.geolocation) return showToast('Device GPS unavailable — click Drop Pin on Map instead.');
          if (custGeoWatchId !== null) {
            navigator.geolocation.clearWatch(custGeoWatchId);
            custGeoWatchId = null;
            if (btn) btn.textContent = '📍 Send My Current Location';
            return showToast('Stopped live customer location sharing.');
          }
          showToast('📡 Detecting & sharing your live GPS with Delivery Partner...');
          if (btn) btn.textContent = '📍 Live Sharing On (Stop)';
          let firstFix = true;
          custGeoWatchId = navigator.geolocation.watchPosition(
            async (pos) => {
              try {
                const lat = pos.coords.latitude;
                const lng = pos.coords.longitude;
                await api(`/api/orders/${orderId}/customer-location`, {
                  method: 'POST',
                  body: JSON.stringify({ lat, lng, label: `Customer Live GPS (±${Math.round(pos.coords.accuracy || 15)}m)` }),
                });
                if (firstFix) {
                  firstFix = false;
                  realMapCtrl?.focusPoint(lat, lng, 15);
                  showToast('🏠 Your real GPS sent to Delivery Boy!');
                }
                lastRouteKey = '';
                refreshTrack();
              } catch {}
            },
            () => {
              if (custGeoWatchId !== null) navigator.geolocation.clearWatch(custGeoWatchId);
              custGeoWatchId = null;
              if (btn) btn.textContent = '📍 Send My Current Location';
              showToast('GPS blocked/unavailable — tap "📌 Drop Pin on Map" to pick exact street location.');
            },
            { enableHighAccuracy: true, maximumAge: 4000, timeout: 12000 }
          );
        });

        $('#lt-dp-gps-btn', body)?.addEventListener('click', () => {
          const btn = $('#lt-dp-gps-btn', body);
          if (!navigator.geolocation) return showToast('Browser GPS unavailable on this device.');
          if (geoWatchId !== null) {
            navigator.geolocation.clearWatch(geoWatchId);
            geoWatchId = null;
            if (btn) btn.textContent = '📡 Share Rider Live GPS';
            return showToast('Stopped Delivery Boy live GPS.');
          }
          showToast('📡 Broadcasting Delivery Boy live GPS...');
          if (btn) btn.textContent = '📡 Rider GPS On (Stop)';
          let firstFix = true;
          geoWatchId = navigator.geolocation.watchPosition(
            async (pos) => {
              try {
                const lat = pos.coords.latitude;
                const lng = pos.coords.longitude;
                await api(`/api/orders/${orderId}/location`, {
                  method: 'POST',
                  body: JSON.stringify({ lat, lng, label: 'Rider Live GPS Signal', autoEta: true }),
                });
                if (firstFix) {
                  firstFix = false;
                  realMapCtrl?.focusPoint(lat, lng, 15);
                  showToast('🛵 Live Rider GPS sent to Customer!');
                }
                lastRouteKey = '';
                refreshTrack();
              } catch {}
            },
            () => {
              geoWatchId = null;
              if (btn) btn.textContent = '📡 Share Rider Live GPS';
              showToast('GPS permission denied — allow location in browser.');
            },
            { enableHighAccuracy: true, maximumAge: 4000, timeout: 12000 }
          );
        });

        $('#track-invoice-btn', body)?.addEventListener('click', () => openInvoiceModal(orderId));
        $('#back-to-orders', body)?.addEventListener('click', () => openDashboard(myOrdersTab()));
      }

      const distLabel = (routeDistKm ?? t.distanceKm) !== null && (routeDistKm ?? t.distanceKm) !== undefined
        ? `${routeDistKm ?? t.distanceKm} km away`
        : '';
      const statusEl = $('#lt-status-label', body);
      if (statusEl) statusEl.textContent = t.status === 'DELIVERED' ? 'DELIVERED AT DOORSTEP' : `LIVE STREET MAP · ${t.status}`;
      const etaEl = $('#lt-eta-text', body);
      if (etaEl) {
        etaEl.innerHTML = t.status === 'DELIVERED'
          ? 'Arrived!'
          : `${distLabel ? `<strong>${escapeHTML(distLabel)}</strong> · ` : ''}ETA: <strong style="color:var(--lime)">~${t.etaMins} mins</strong> · Ping: ${escapeHTML(pingTime)}`;
      }
      const hintEl = $('#lt-gps-hint', body);
      if (hintEl) {
        hintEl.textContent = t.custGpsShared
          ? `Customer Live GPS Active ✓ (${Number(t.destLat).toFixed(4)}, ${Number(t.destLng).toFixed(4)})`
          : 'Customer can send exact live location or drop a pin on the map above.';
      }
      const navLink = $('#lt-nav-cust', body);
      if (navLink) navLink.href = navUrl;
      const navLinkTop = $('#lt-nav-cust-top', body);
      if (navLinkTop) navLinkTop.href = navUrl;

      const teleEl = $('#lt-telemetry', body);
      if (teleEl) {
        teleEl.innerHTML = `
          <div class="live-telemetry-box">
            <small>DELIVERY BOY LOCATION</small>
            <strong>📍 ${escapeHTML(t.locationLabel)}</strong>
          </div>
          <div class="live-telemetry-box">
            <small>DELIVERY PARTNER</small>
            <strong>${t.deliveryPartnerName ? `🚚 ${escapeHTML(t.deliveryPartnerName)}${t.deliveryPartnerPhone ? ` · <a href="tel:${escapeHTML(t.deliveryPartnerPhone)}" style="color:var(--lime);text-decoration:underline">${escapeHTML(t.deliveryPartnerPhone)}</a>` : ''}` : 'Awaiting rider pickup...'}</strong>
          </div>
          <div class="live-telemetry-box">
            <small>CUSTOMER PIN &amp; RIDER GPS</small>
            <strong>${t.custGpsShared ? '🏠 Customer Live ✓' : '🏠 PIN Approx'} · <a href="${gmap}" target="_blank" rel="noopener" style="color:var(--lime);text-decoration:underline;font-size:11px">Google Map ↗</a></strong>
          </div>
        `;
      }

      const alertsEl = $('#lt-alerts-wrap', body);
      if (alertsEl) {
        alertsEl.innerHTML = `
          ${t.deliveryOtpActive && t.status !== 'DELIVERED' ? `
            <div class="cust-otp-alert">
              <div>
                <strong>🔐 Delivery OTP Sent to Your Gmail!</strong>
                <div style="font-size:11px;margin-top:2px;color:#14532d">Check your Gmail Inbox (${escapeHTML(state.user?.email || '')}) for your 6-digit Delivery OTP. Share it with your Delivery Partner only after receiving your package.</div>
                ${t.deliveryOtpPreview ? `<div style="margin-top:5px;font-size:12px"><strong>App Backup OTP:</strong> <code style="font-size:14px;font-weight:800;letter-spacing:2px;color:#111">${escapeHTML(t.deliveryOtpPreview)}</code></div>` : ''}
              </div>
            </div>
          ` : ''}
          ${t.returnStatus ? `
            <div class="cust-return-banner">
              <strong>🔁 ${escapeHTML(t.returnType || 'RETURN')} STATUS: ${escapeHTML(t.returnStatus.replace(/_/g, ' '))}</strong>
              <div style="font-size:11px;margin-top:3px">Reason: ${escapeHTML(t.returnReason || 'Requested by customer')}${t.returnPartnerName ? ` · Pickup Partner: <strong>${escapeHTML(t.returnPartnerName)}</strong>` : ' · Assigning nearest pickup boy'}</div>
            </div>
          ` : ''}
        `;
      }

      const timelineEl = $('#lt-timeline-wrap', body);
      if (timelineEl) {
        timelineEl.innerHTML = (t.events || []).length
          ? `<div class="track-timeline">
              <div class="track-timeline-head">LIVE LOCATION HISTORY (${t.events.length})</div>
              ${t.events.map((ev, idx) => `
                <div class="track-ev ${idx === 0 ? 'latest' : ''}">
                  <span class="track-ev-dot"></span>
                  <div class="track-ev-copy">
                    <strong>${escapeHTML(ev.location_label || ev.status)}</strong>
                    <small>${ev.status ? `${escapeHTML(ev.status)} · ` : ''}${formatPing(ev.created_at)}${ev.updated_by ? ` · by ${escapeHTML(ev.updated_by)}` : ''}${ev.note ? ` · "${escapeHTML(ev.note)}"` : ''}</small>
                  </div>
                </div>
              `).join('')}
            </div>`
          : '';
      }

      const stepEl = $('#lt-stepper-wrap', body);
      if (stepEl) stepEl.innerHTML = orderStepperHTML(t.status);

      realMapCtrl?.update({
        hubLat: t.hubLat, hubLng: t.hubLng, hubLabel: t.hubLabel, showHub: Boolean(t.showHub),
        destLat: t.destLat, destLng: t.destLng, destLabel: t.custLocLabel || 'Customer', custGpsShared: t.custGpsShared,
        dpLat: t.dpLat, dpLng: t.dpLng, dpLabel: t.deliveryPartnerName || 'Delivery Partner',
      });
      syncRoute(t);

      if ((t.status === 'DELIVERED' && !t.returnStatus) || t.status === 'CANCELLED' || t.returnStatus === 'COMPLETED') {
        if (trackPollTimer) { clearInterval(trackPollTimer); trackPollTimer = null; }
      }
    } catch (err) {
      const body = $('#live-track-body');
      if (body && !layoutReady) body.innerHTML = `<div class="dash-empty">${escapeHTML(err.message)}</div>`;
    }
  }

  await refreshTrack();
  trackPollTimer = setInterval(refreshTrack, 2500);
}

function openReturnModal(order) {
  showOverlay(`
    <section class="modal" role="dialog" aria-modal="true" aria-label="7-Day Return or Replacement">
      <div class="modal-head">
        <div><div class="modal-kicker">7-DAY EASY RETURN &amp; REPLACEMENT</div><h2>Order #${order.id}</h2></div>
        <button class="close-button" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <form class="form-stack" id="return-req-form">
          <div class="form-field">
            <label>Choose Request Type</label>
            <div class="payment-options">
              <label class="payment-option"><input type="radio" name="type" value="REPLACEMENT" checked /> 🔄 7-Day Free Replacement</label>
              <label class="payment-option"><input type="radio" name="type" value="RETURN" /> 💸 Return &amp; Full Refund</label>
            </div>
          </div>
          <div class="form-field">
            <label for="ret-reason-sel">Reason</label>
            <select id="ret-reason-sel" name="reasonPreset">
              <option value="Damaged or defective item received">Damaged or defective item received</option>
              <option value="Size, fit, or color mismatch">Size, fit, or color mismatch</option>
              <option value="Different product delivered">Different product delivered</option>
              <option value="Quality not as expected">Quality not as expected</option>
              <option value="Other">Other reason...</option>
            </select>
          </div>
          <div class="form-field">
            <label for="ret-note">Additional Details (Optional)</label>
            <textarea id="ret-note" name="note" maxlength="160" placeholder="Write issue details for pickup boy..."></textarea>
          </div>
          <div class="form-error" id="ret-error"></div>
          <div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap">
            <button type="button" class="button button-outline" id="ret-cancel-btn">← Back</button>
            <button type="submit" class="button button-orange" id="ret-submit-btn">🔄 Submit Reverse Pickup Request →</button>
          </div>
        </form>
      </div>
    </section>
  `, true);
  $('#ret-cancel-btn')?.addEventListener('click', () => openDashboard(myOrdersTab()));
  $('#return-req-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#ret-submit-btn');
    const errEl = $('#ret-error');
    btn.disabled = true; errEl.textContent = '';
    const fd = new FormData(e.currentTarget);
    const preset = String(fd.get('reasonPreset') || '').trim();
    const extra = String(fd.get('note') || '').trim();
    const reason = extra ? (preset === 'Other' ? extra : `${preset} — ${extra}`) : preset;
    try {
      await api(`/api/orders/${order.id}/return-request`, {
        method: 'POST',
        body: JSON.stringify({ type: fd.get('type'), reason }),
      });
      showToast(`🔄 Reverse pickup scheduled for Order #${order.id}!`);
      openDashboard(myOrdersTab());
    } catch (err) {
      errEl.textContent = err.message;
      btn.disabled = false;
    }
  });
}

function orderRowsHTML(orders, user, forceCustomerView = false) {
  if (!orders.length) return `<div class="dash-empty">${(!forceCustomerView && user.role === 'delivery') ? 'No assigned deliveries, pickups or reverse pickups right now.' : 'No orders found. Place an order to track products live!'}</div>`;
  const canManageOrders = ['manager', 'admin'].includes(user.role);
  if (!forceCustomerView && user.role === 'delivery') {
    return orders.map(order => {
      const items = order.items || [];
      const addr = getAddress(order);
      const isMine = order.delivery_partner_id === user.id;
      const isPool = !order.delivery_partner_id && ['CONFIRMED', 'PACKED'].includes(order.status);
      const canUpdateLoc = ['CONFIRMED', 'PACKED', 'SHIPPED'].includes(order.status) && (!order.delivery_partner_id || isMine);
      const hasReturn = Boolean(order.return_status);
      const isOpenReverse = hasReturn && ['RETURN_REQUESTED', 'REPLACEMENT_REQUESTED'].includes(order.return_status) && !order.return_partner_id;
      const isMyReverse = hasReturn && (!order.return_partner_id || order.return_partner_id === user.id);
      const phone = addr.phone || order.customer_phone || '';
      return `<div class="order-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <strong>Order #${order.id}</strong>
            <span class="status-pill" style="margin-left:6px">${escapeHTML(order.status)}</span>
            ${order.delivery_mode === 'INSTANT' ? '<span class="instant-pill" style="margin-left:4px">⚡ 15-MIN INSTANT</span>' : ''}
            ${order.prescription_img ? '<span class="rx-pill" style="margin-left:4px">℞ Rx Verified</span>' : ''}
            ${isPool ? '<span class="status-pill" style="margin-left:4px;background:#fff3e0;color:#b45309">OPEN PICKUP</span>' : ''}
            ${hasReturn ? `<span class="status-pill" style="margin-left:4px;background:#ede9fe;color:#5b21b6">🔁 REVERSE PICKUP · ${escapeHTML(order.return_status.replace(/_/g, ' '))}</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <span class="status-pill">${order.payment_method === 'COD' ? `💵 Collect COD ${money(order.total)}` : `✓ Prepaid (${escapeHTML(order.payment_method)})`}</span>
          </div>
        </div>
        <div style="font-size:11.5px;color:#364158;margin-top:7px">
          <strong>Customer:</strong> ${escapeHTML(addr.name || order.customer_name || 'Customer')}
          ${phone ? `· <a href="tel:${escapeHTML(phone)}" style="color:var(--blue);font-weight:700">📞 ${escapeHTML(phone)}</a>` : ''}
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:3px">📍 ${escapeHTML([addr.line1, addr.city, addr.state, addr.pincode].filter(Boolean).join(', '))}</div>
        ${order.hub_name ? `<div style="font-size:11px;margin-top:5px;padding:6px 9px;border-radius:8px;background:#eff6ff;border:1px solid #bfdbfe;color:#1e3a8a;font-weight:700">🏢 Pickup Hub: <strong>${escapeHTML(order.hub_name)}</strong>${order.hub_address ? ` (${escapeHTML(order.hub_address)})` : ''}${Number.isFinite(Number(order.hub_lat)) && Number.isFinite(Number(order.hub_lng)) ? ` · <a href="https://www.google.com/maps/dir/?api=1&destination=${order.hub_lat},${order.hub_lng}" target="_blank" rel="noopener" style="color:var(--blue);text-decoration:underline">🧭 Go to Hub ↗</a>` : ''}</div>` : ''}
        <div style="font-size:11px;margin-top:5px;color:${order.cust_gps_shared ? '#15803d' : '#b45309'};font-weight:700">
          ${order.cust_gps_shared ? `🏠 Customer Shared Live GPS ✓ (${Number(order.dest_lat).toFixed(4)}, ${Number(order.dest_lng).toFixed(4)})` : '🏠 Destination PIN Estimate (Customer can share exact GPS)'}
          ${order.dest_lat && order.dest_lng ? ` · <a href="https://www.google.com/maps/dir/?api=1&destination=${order.dest_lat},${order.dest_lng}" target="_blank" rel="noopener" style="color:var(--blue);text-decoration:underline">🧭 Navigate in Google Maps ↗</a>` : ''}
        </div>
        <div class="dp-products-list">
          ${items.map(i => `<span class="dp-pid-chip"><strong>Product ID #${i.product_id}</strong> · ${escapeHTML(i.title)} × ${i.quantity}</span>`).join('')}
        </div>
        ${order.dp_location_label ? `<div style="font-size:11px;color:var(--blue);margin-top:6px;font-weight:800">📡 Rider Broadcast: ${escapeHTML(order.dp_location_label)}${order.dp_eta_mins !== null && order.dp_eta_mins !== undefined ? ` · ~${order.dp_eta_mins} mins ETA` : ''}</div>` : ''}
        ${order.delivery_notes ? `<div style="font-size:10.5px;color:var(--green);margin-top:4px">Note: ${escapeHTML(order.delivery_notes)}</div>` : ''}
        ${hasReturn ? `
          <div class="dp-reverse-box">
            <div class="dp-reverse-head">🔁 7-DAY ${escapeHTML(order.return_type || 'RETURN')} REVERSE PICKUP</div>
            <div style="font-size:11px;color:#3b0764;margin-bottom:8px">
              <strong>Status:</strong> ${escapeHTML(order.return_status.replace(/_/g, ' '))} · <strong>Reason:</strong> ${escapeHTML(order.return_reason || 'Customer requested pickup')}
            </div>
            ${isMyReverse && order.return_status !== 'COMPLETED' ? `
              <div style="display:flex;gap:7px;flex-wrap:wrap">
                ${isOpenReverse ? `<button type="button" class="button button-blue" style="min-height:33px;padding:0 12px;font-size:11px" data-ret-claim="${order.id}">📦 Claim Reverse Pickup</button>` : ''}
                ${['RETURN_REQUESTED', 'REPLACEMENT_REQUESTED', 'PICKUP_ASSIGNED'].includes(order.return_status) ? `<button type="button" class="button button-amber" style="min-height:33px;padding:0 12px;font-size:11px" data-ret-id="${order.id}" data-ret-status="PICKED_UP">🚚 Mark Item Picked Up</button>` : ''}
                ${['PICKUP_ASSIGNED', 'PICKED_UP'].includes(order.return_status) ? `<button type="button" class="button button-lime" style="min-height:33px;padding:0 12px;font-size:11px" data-ret-id="${order.id}" data-ret-status="COMPLETED">✅ Complete ${escapeHTML(order.return_type || 'Return')}</button>` : ''}
              </div>
            ` : ''}
          </div>
        ` : ''}
        ${canUpdateLoc ? `
          <div class="dp-loc-updater">
            <div class="dp-loc-updater-head">UPDATE LIVE PRODUCT LOCATION FOR CUSTOMER</div>
            <div class="dp-loc-inputs">
              <input id="dp-loc-${order.id}" placeholder="Enter current place / hub / street (e.g. Vijay Nagar Square)" value="" />
              <input id="dp-eta-${order.id}" type="number" min="1" max="180" value="${Number(order.dp_eta_mins || 15)}" title="ETA in minutes" placeholder="ETA min" />
            </div>
            <div class="dp-loc-chips">
              ${['Picked Up from Hub', 'Crossed Main Highway', 'Entered City Sector', '2 km from Customer', 'At Customer Gate'].map(p => `<button type="button" data-dp-preset="${escapeHTML(p)}" data-target-loc="dp-loc-${order.id}">${p}</button>`).join('')}
            </div>
            <div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:7px;align-items:center">
              <input id="dp-note-${order.id}" placeholder="Optional landmark note..." style="flex:1;min-width:150px;height:33px;border:1px solid var(--line);border-radius:7px;padding:0 10px;font-size:11px;background:#fff" />
              <button class="button button-blue" style="min-height:33px;padding:0 13px;font-size:11px" data-dp-push="${order.id}">📍 Send Location Update</button>
            </div>
          </div>
        ` : ''}
        ${canUpdateLoc ? `
          <div class="dp-otp-box">
            <div class="dp-otp-box-head">
              <span>🔐 DOORSTEP DELIVERY OTP VERIFICATION</span>
              ${order.delivery_otp_active ? `<span class="dp-otp-sent-tag">✓ OTP Sent${order.customer_email_masked ? ` to ${escapeHTML(order.customer_email_masked)}` : ''}</span>` : ''}
            </div>
            <div style="font-size:11px;color:#5b4a20;margin-bottom:7px">Reached the customer? Send a 6-digit OTP to the customer's Gmail, ask them for the code, and verify below to deliver.</div>
            <label style="display:flex;align-items:center;gap:6px;font-size:11px;font-weight:700;color:#14532d;margin-bottom:7px;cursor:pointer">
              <input type="checkbox" id="dp-obd-${order.id}" /> 📦 Open Box Delivery (OBD): Package opened &amp; inspected with Customer ✓
            </label>
            <div class="dp-otp-actions">
              <button type="button" class="button button-amber" style="min-height:34px;padding:0 12px;font-size:11px" data-dp-send-otp="${order.id}">${order.delivery_otp_active ? '↻ Resend OTP to Customer Gmail' : '📧 Send Delivery OTP to Customer Gmail'}</button>
              <input id="dp-otp-input-${order.id}" type="text" inputmode="numeric" maxlength="6" placeholder="6-digit OTP" aria-label="Enter 6-digit customer OTP" />
              <button type="button" class="button button-orange" style="min-height:34px;padding:0 13px;font-size:11px" data-dp-verify-otp="${order.id}">✅ Verify OTP &amp; Deliver</button>
            </div>
          </div>
        ` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
          ${isPool ? `<button class="button button-lime" style="min-height:34px;padding:0 12px" data-dp-claim="${order.id}">📦 Claim Pickup &amp; Start Delivery</button>` : ''}
          ${isMine && order.status === 'PACKED' ? `<button class="button button-outline" style="min-height:34px;padding:0 12px" data-dp-update="${order.id}" data-dp-status="SHIPPED">🚚 Start Delivery</button>` : ''}
          ${canUpdateLoc ? `<button class="button button-outline" style="min-height:34px;padding:0 12px" data-dp-gps="${order.id}">📡 Share Live Rider GPS</button>` : ''}
          <button class="button button-blue" style="min-height:34px;padding:0 12px" data-track-live="${order.id}">🗺️ Real Street Map</button>
          ${canUpdateLoc ? `<button class="button button-outline" style="min-height:34px;padding:0 12px" data-dp-sim="${order.id}">🚗 Simulate Route</button>` : ''}
        </div>
      </div>`;
    }).join('');
  }
  if (forceCustomerView || user.role === 'customer') {
    return orders.map(order => {
      const items = order.items || [];
      const addr = getAddress(order);
      const cancellable = ['CONFIRMED', 'PACKED'].includes(order.status);
      const refTime = new Date(order.delivered_at || order.dp_updated_at || order.created_at).getTime();
      const canReturn = order.status === 'DELIVERED' && !order.return_status && (!Number.isFinite(refTime) || Date.now() - refTime <= 7 * 86400000);
      return `<div class="order-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <strong>Order #${order.id} · ${formatDate(order.created_at)}</strong>
            ${order.delivery_mode === 'INSTANT' ? '<span class="instant-pill" style="margin-left:6px">⚡ 15-MIN INSTANT</span>' : ''}
            ${order.prescription_img ? '<span class="rx-pill" style="margin-left:4px">℞ Rx Attached</span>' : ''}
            ${order.obd_checked ? '<span class="instant-pill" style="margin-left:4px">📦 Open Box Verified ✓</span>' : ''}
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="status-pill">${escapeHTML(order.payment_method || 'COD')}${order.payment_status === 'PAID' ? ' · PAID ✓' : order.payment_status === 'PENDING_VERIFICATION' ? ' · ⏳ VERIFYING UTR' : order.payment_status === 'FAILED' ? ' · ✕ FAILED' : ''}</span>
            <strong>${money(order.total)}</strong>
            ${order.status !== 'CANCELLED' ? `<button class="button button-lime" style="min-height:30px;padding:0 12px;font-size:10.5px" data-track-live="${order.id}">🗺️ Real Live Map</button>` : ''}
            ${!['DELIVERED', 'CANCELLED'].includes(order.status) ? `<button class="button button-outline" style="min-height:30px;padding:0 11px;font-size:10.5px" data-cust-gps="${order.id}">📍 Send My GPS</button>` : ''}
            <button class="button button-blue" style="min-height:30px;padding:0 11px;font-size:10.5px" data-invoice-id="${order.id}">🧾 Invoice PDF</button>
            ${canReturn ? `<button class="button button-outline" style="min-height:30px;padding:0 11px;font-size:10.5px" data-return-req="${order.id}">🔄 7-Day Return / Replace</button>` : ''}
            ${cancellable ? `<button class="danger-link" data-cancel-order="${order.id}">Cancel Order</button>` : ''}
          </div>
        </div>
        <div class="dp-products-list">
          ${items.map(i => `<span class="dp-pid-chip"><img src="${escapeHTML(i.image)}" alt="" /> <strong>PID #${i.product_id}</strong> · ${escapeHTML(i.title)}${i.variant ? ` (${escapeHTML(i.variant)})` : ''} × ${i.quantity}</span>`).join('')}
        </div>
        <div style="font-size:10.5px;color:var(--muted);margin-top:5px">Deliver to: ${escapeHTML([addr.name, addr.line1, addr.city, addr.pincode].filter(Boolean).join(', '))}</div>
        ${order.dp_location_label && order.status !== 'CANCELLED' ? `<div class="cust-live-loc-pill">📍 Current Location: <strong>${escapeHTML(order.dp_location_label)}</strong>${order.dp_eta_mins ? ` · ~${order.dp_eta_mins} mins ETA` : ''}</div>` : ''}
        ${order.delivery_otp_active && order.status !== 'DELIVERED' ? `<div class="cust-otp-alert" style="margin-top:7px"><div><strong>🔐 Delivery OTP Sent to Your Gmail!</strong><div style="font-size:10.5px;margin-top:2px;color:#14532d">Check your Gmail Inbox for your 6-digit handover OTP &amp; share it only when you receive your item.</div>${order.delivery_otp_preview ? `<div style="margin-top:4px;font-size:11.5px"><strong>App Backup OTP:</strong> <code style="font-size:13px;font-weight:800;letter-spacing:2px;color:#111">${escapeHTML(order.delivery_otp_preview)}</code></div>` : ''}</div></div>` : ''}
        ${Number(order.refund_amount || 0) > 0 ? `<div class="cust-otp-alert" style="margin-top:7px"><div><strong>💸 ${money(order.refund_amount)} Refund Credited to Your SHOPNEX Wallet!</strong><div style="font-size:10.5px;margin-top:2px;color:#14532d">Processed on behalf of Admin (${escapeHTML(order.refunded_by || 'Admin')}) · Use this balance on any future order.</div></div></div>` : ''}
        ${order.return_status ? `<div class="cust-return-banner" style="margin-top:7px"><strong>🔁 ${escapeHTML(order.return_type || 'RETURN')}: ${escapeHTML(order.return_status.replace(/_/g, ' '))}</strong><div style="font-size:10.5px;margin-top:2px">${escapeHTML(order.return_reason || '')}${order.return_partner_name ? ` · Pickup Boy: <strong>${escapeHTML(order.return_partner_name)}</strong>` : ''}</div></div>` : ''}
        ${order.delivery_partner_name ? `<div style="font-size:10.5px;color:#2b3852;margin-top:4px;font-weight:700">🚚 Delivery Partner: ${escapeHTML(order.delivery_partner_name)}${order.delivery_partner_phone ? ` (<a href="tel:${escapeHTML(order.delivery_partner_phone)}" style="color:var(--blue);text-decoration:underline">${escapeHTML(order.delivery_partner_phone)}</a>)` : ''}</div>` : ''}
        ${order.external_ref ? `<div style="font-size:10.5px;color:var(--green);margin-top:4px;font-weight:700">🔗 External Ref: ${escapeHTML(order.external_ref)}${order.tracking_url ? ` · <a href="${escapeHTML(order.tracking_url)}" target="_blank" rel="noopener" style="text-decoration:underline">Track Package ↗</a>` : ''}</div>` : ''}
        ${orderStepperHTML(order.status)}
      </div>`;
    }).join('');
  }
  return `<div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>Order</th><th>Customer</th><th>Placed</th><th>Items</th><th>Total</th><th>Status</th>${canManageOrders ? '<th>Update</th>' : ''}</tr></thead><tbody>${orders.map(order => {
    const items = order.items || [];
    const total = user.role === 'seller' ? items.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0) : Number(order.total);
    return `<tr><td><strong>#${order.id}</strong></td><td>${escapeHTML(order.customer_name || 'Customer')}</td><td>${formatDate(order.created_at)}</td><td>${items.reduce((sum, item) => sum + Number(item.quantity), 0)} items</td><td>${money(total)}</td><td><span class="status-pill">${escapeHTML(order.status)}</span></td>${canManageOrders ? `<td><select data-order-status="${order.id}" data-start-status="${escapeHTML(order.status)}">${['CONFIRMED','PACKED','SHIPPED','DELIVERED','CANCELLED'].map(status => `<option value="${status}" ${status === order.status ? 'selected' : ''}>${status}</option>`).join('')}</select></td>` : ''}</tr>`;
  }).join('')}</tbody></table></div>`;
}

async function openDashboard(tab = 'overview') {
  if (!state.user) return openAuth('login');
  const user = state.user;
  const isDelivery = user.role === 'delivery';
  const staff = ['seller', 'manager', 'admin', 'delivery'].includes(user.role);
  const allowed = isDelivery
    ? ['overview', 'hubs', 'orders', 'my-orders', 'wallet', 'refer', 'support', 'account']
    : user.role === 'admin'
      ? ['overview', 'products', 'orders', 'my-orders', 'wallet', 'refer', 'support', 'people', 'account']
      : user.role === 'manager'
        ? ['overview', 'products', 'orders', 'my-orders', 'wallet', 'refer', 'support', 'account']
        : user.role === 'seller'
          ? ['overview', 'products', 'orders', 'my-orders', 'wallet', 'refer', 'support', 'account']
          : ['orders', 'wallet', 'refer', 'support', 'account'];
  if (!allowed.includes(tab)) tab = allowed[0];

  showOverlay(`<section class="modal wide" role="dialog" aria-modal="true" aria-label="SHOPNEX workspace"><div class="modal-head"><div><div class="modal-kicker">${isDelivery ? 'DELIVERY PARTNER HUB' : staff ? 'SHOPNEX WORKSPACE' : 'MY ACCOUNT'}</div><h2>${staff ? `${roleNames[user.role]} Studio` : 'Orders, Wallet, Support & Profile'}</h2></div><button class="close-button" aria-label="Close">×</button></div><div class="dashboard"><aside class="dash-sidebar"><div class="dash-user">${userAvatarHTML(user, 42)}<div style="min-width:0"><strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHTML(user.name)}</strong><small>${roleNames[user.role]}</small></div></div><nav class="dash-nav">${allowed.map(view => `<button data-dash-tab="${view}" class="${view === tab ? 'active' : ''}">${view === 'overview' ? '◈ Overview' : view === 'hubs' ? '🏢 Hubs & Pickups' : view === 'products' ? '▦ Products' : view === 'my-orders' ? '🛍️ My Purchases' : view === 'orders' ? (isDelivery ? '🚚 Deliveries' : (staff ? '📦 Store Orders' : '📦 Orders')) : view === 'wallet' ? '💳 My Wallet' : view === 'refer' ? '🎁 Refer & Earn' : view === 'support' ? '🎧 Support' : view === 'people' ? '♙ People' : '👤 Profile'}</button>`).join('')}</nav></aside><div class="dash-content" id="dash-content"><div class="dash-empty">Loading workspace...</div></div></div></section>`, true);
  $$('[data-dash-tab]').forEach(button => button.addEventListener('click', () => openDashboard(button.dataset.dashTab)));
  const content = $('#dash-content');

  try {
    if (tab === 'overview') {
      const stats = await api('/api/dashboard');
      if (isDelivery) {
        content.innerHTML = `<h3>Ready for deliveries, ${escapeHTML(user.name.split(' ')[0])}.</h3><p class="dash-subtitle">Your active delivery route, reverse pickups &amp; open pickup summary.</p><div class="metric-grid"><div class="metric-card"><small>Assigned Active</small><strong>${stats.assigned}</strong></div><div class="metric-card"><small>Delivered</small><strong>${stats.delivered}</strong></div><div class="metric-card"><small>Open Pickups</small><strong>${stats.pool}</strong></div><div class="metric-card"><small>Reverse Pickups</small><strong>${stats.reversePickups ?? 0}</strong></div><div class="metric-card"><small>COD to Collect</small><strong>${money(stats.codToCollect)}</strong></div></div><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="button button-orange" data-jump="orders">Open My Deliveries &amp; Pickups →</button><button class="button button-outline" data-jump="my-orders">🛍️ My Personal Orders →</button></div>`;
      } else {
        content.innerHTML = `<h3>Welcome, ${escapeHTML(user.name.split(' ')[0])}.</h3><p class="dash-subtitle">Real-time store metrics from SQLite.</p><div class="metric-grid"><div class="metric-card"><small>Live Products</small><strong>${stats.products}</strong></div>${user.role === 'seller' ? `<div class="metric-card"><small>Pending Approval</small><strong>${stats.pendingProducts ?? 0}</strong></div>` : ''}<div class="metric-card"><small>Total Orders</small><strong>${stats.orders}</strong></div><div class="metric-card"><small>${user.role === 'seller' ? 'Your Sales' : 'Order Value'}</small><strong>${money(stats.sales)}</strong></div>${['manager', 'admin'].includes(user.role) ? `<div class="metric-card"><small>Open Support</small><strong>${stats.openTickets || 0}</strong></div>` : ''}${user.role === 'admin' ? `<div class="metric-card"><small>Customers</small><strong>${stats.customers}</strong></div>` : ''}</div><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="button button-outline" data-jump="products">Manage Products →</button><button class="button button-outline" data-jump="orders">Store Orders →</button><button class="button button-outline" data-jump="my-orders">🛍️ My Purchases →</button>${['manager', 'admin'].includes(user.role) ? '<button class="button button-lime" data-jump="support">🎧 Open Support Inbox →</button>' : ''}${user.role === 'admin' ? '<button class="button button-outline" data-jump="people">Manage Users →</button>' : ''}</div>`;
      }
      $$('[data-jump]', content).forEach(button => button.addEventListener('click', () => openDashboard(button.dataset.jump)));
    } else if (tab === 'products') {
      const result = await api('/api/my-products');
      const products = result.products;
      const isSellerUser = user.role === 'seller';
      content.innerHTML = `<div class="dash-toolbar"><div><h3>Products (${products.length})</h3><p class="dash-subtitle" style="margin:3px 0 0">${isSellerUser ? 'Naye products Admin approval ke liye jate hain — Admin approve karte hi live list honge.' : 'Manage 3D models, stock, and pricing.'}</p></div><button class="button button-lime" id="add-product">＋ Add 3D Product</button></div>${products.length ? `<div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>Product</th><th>3D Model</th><th>Price</th><th>Stock</th><th>Status</th><th>Actions</th></tr></thead><tbody>${products.map(product => {
        const st = product.approval_status || 'APPROVED';
        const statusCell = st === 'PENDING'
          ? '<span class="status-pill" style="background:#fef3c7;color:#b45309">⏳ PENDING ADMIN</span>'
          : st === 'REJECTED'
            ? `<span class="status-pill" style="background:#fee2e2;color:#b91c1c">✕ REJECTED</span>${product.review_note ? `<div style="font-size:10px;color:#b91c1c;margin-top:3px;max-width:160px">${escapeHTML(product.review_note)}</div>` : ''}`
            : `<span class="status-pill">${product.is_active ? 'LIVE' : 'HIDDEN'}</span>`;
        const canToggle = !isSellerUser || st === 'APPROVED';
        return `<tr><td><span class="product-manage-title"><img src="${escapeHTML(product.image)}" alt="" /><strong>${escapeHTML(product.title)}</strong></span></td><td><code>${escapeHTML(product.model3d || 'box')}</code></td><td>${money(product.price)}</td><td>${product.stock}</td><td>${statusCell}</td><td><button class="danger-link" data-edit-product="${product.id}">${st === 'REJECTED' ? 'Fix & Resubmit' : 'Edit'}</button>${canToggle ? ` · <button class="danger-link" data-toggle-product="${product.id}" data-next-active="${!product.is_active}">${product.is_active ? 'Hide' : 'Publish'}</button>` : ''}</td></tr>`;
      }).join('')}</tbody></table></div>` : '<div class="dash-empty">No products yet.</div>'}`;
      $('#add-product').addEventListener('click', () => openProductForm());
      $$('[data-edit-product]', content).forEach(button => button.addEventListener('click', () => openProductForm(products.find(p => p.id === Number(button.dataset.editProduct)))));
      $$('[data-toggle-product]', content).forEach(button => button.addEventListener('click', async () => {
        const active = button.dataset.nextActive === 'true';
        try { await api(`/api/products/${button.dataset.toggleProduct}/visibility`, { method: 'PATCH', body: JSON.stringify({ active }) }); showToast(active ? 'Product published.' : 'Product hidden.'); openDashboard('products'); loadProducts(); }
        catch (error) { showToast(error.message); }
      }));
    } else if (tab === 'orders' || tab === 'my-orders') {
      const isMyPurchases = tab === 'my-orders' || user.role === 'customer';
      const ordersApiUrl = isMyPurchases ? '/api/orders?mine=1' : '/api/orders';
      let allOrders = (await api(ordersApiUrl)).orders || [];
      let filterText = '';
      content.innerHTML = `
        <div class="dash-toolbar">
          <div>
            <h3>${isMyPurchases ? 'My Orders & Live Product Tracking' : (isDelivery ? 'My Deliveries & Live Location Updater' : 'Store Order Management')}</h3>
            <p class="dash-subtitle" style="margin:3px 0 0">${isMyPurchases ? 'Track everything you ordered on SHOPNEX in real time, download Invoice PDF, or request returns.' : (isDelivery ? 'Select any customer order / Product ID and push live location updates directly.' : 'Update customer fulfillment progress.')}</p>
          </div>
          ${isMyPurchases ? '<span class="live-badge-mini"><span class="live-pulse-dot"></span> Auto-Syncing Live</span>' : ''}
        </div>
        <div class="orders-search-bar">
          <input id="orders-filter-input" type="search" placeholder="${(!isMyPurchases && isDelivery) ? 'Search by Order ID (#5), Product ID (#3), product name or customer...' : 'Filter by Order ID, Product ID (#3) or product name...'}" />
        </div>
        <div id="orders-list-mount"></div>
      `;

      const bindOrderActions = (mount) => {
        $$('[data-dp-preset]', mount).forEach(btn => btn.addEventListener('click', () => {
          const inp = $(`#${btn.dataset.targetLoc}`, mount);
          if (inp) { inp.value = btn.dataset.dpPreset; inp.focus(); }
        }));
        $$('[data-dp-push]', mount).forEach(btn => btn.addEventListener('click', async () => {
          const oid = Number(btn.dataset.dpPush);
          const locInput = $(`#dp-loc-${oid}`, mount);
          const etaInput = $(`#dp-eta-${oid}`, mount);
          const noteInput = $(`#dp-note-${oid}`, mount);
          const label = locInput?.value.trim() || 'Out for Delivery · Live Checkpoint';
          const etaMins = Math.max(0, Number(etaInput?.value || 15));
          const note = noteInput?.value.trim() || '';
          btn.disabled = true;
          btn.textContent = 'Updating...';
          const sendLoc = async (coords = {}) => {
            try {
              await api(`/api/orders/${oid}/location`, {
                method: 'POST',
                body: JSON.stringify({ ...coords, label, etaMins, note }),
              });
              showToast(`📍 Order #${oid} location updated: ${label}`);
              allOrders = (await api('/api/orders')).orders || [];
              renderOrderMount();
            } catch (err) {
              showToast(err.message);
              btn.disabled = false;
              btn.textContent = '📍 Send Location Update';
            }
          };
          if (navigator.geolocation) {
            let sent = false;
            navigator.geolocation.getCurrentPosition(
              (pos) => { if (!sent) { sent = true; sendLoc({ lat: pos.coords.latitude, lng: pos.coords.longitude }); } },
              () => { if (!sent) { sent = true; sendLoc(); } },
              { enableHighAccuracy: true, timeout: 1800, maximumAge: 5000 }
            );
            setTimeout(() => { if (!sent) { sent = true; sendLoc(); } }, 2000);
          } else {
            await sendLoc();
          }
        }));
        $$('[data-dp-send-otp]', mount).forEach(btn => btn.addEventListener('click', async () => {
          const oid = Number(btn.dataset.dpSendOtp);
          btn.disabled = true;
          btn.textContent = 'Sending OTP to Customer Gmail...';
          try {
            const res = await api(`/api/orders/${oid}/delivery-otp-send`, { method: 'POST' });
            showToast(`📧 ${res.message}`);
            allOrders = (await api('/api/orders')).orders || [];
            renderOrderMount();
            $(`#dp-otp-input-${oid}`, mount)?.focus();
          } catch (err) {
            showToast(err.message);
            btn.disabled = false;
            btn.textContent = '📧 Send Delivery OTP to Customer Gmail';
          }
        }));
        $$('[data-dp-verify-otp]', mount).forEach(btn => btn.addEventListener('click', async () => {
          const oid = Number(btn.dataset.dpVerifyOtp);
          const otp = $(`#dp-otp-input-${oid}`, mount)?.value.replace(/\D/g, '').slice(0, 6) || '';
          const notes = $(`#dp-note-${oid}`, mount)?.value.trim() || '';
          if (otp.length !== 6) {
            $(`#dp-otp-input-${oid}`, mount)?.focus();
            return showToast('Ask customer for the 6-digit OTP sent to their Gmail and enter it here.');
          }
          btn.disabled = true;
          btn.textContent = 'Verifying OTP...';
          try {
            const obdChecked = Boolean($(`#dp-obd-${oid}`, mount)?.checked);
            const res = await api(`/api/orders/${oid}/delivery-otp-verify`, { method: 'POST', body: JSON.stringify({ otp, notes, obdChecked }) });
            showToast(res.deliveredEmailSent ? `✅ OTP Verified! Order #${oid} delivered & confirmation mail sent to customer!` : `✅ OTP Verified! Order #${oid} delivered successfully!`);
            allOrders = (await api('/api/orders')).orders || [];
            renderOrderMount();
          } catch (err) {
            showToast(err.message);
            btn.disabled = false;
            btn.textContent = '✅ Verify OTP & Deliver';
          }
        }));
        $$('[data-dp-claim]', mount).forEach(btn => btn.addEventListener('click', async () => {
          try { await api(`/api/orders/${btn.dataset.dpClaim}/claim`, { method: 'POST' }); showToast(`Order #${btn.dataset.dpClaim} claimed & out for delivery!`); allOrders = (await api('/api/orders')).orders || []; renderOrderMount(); }
          catch (err) { showToast(err.message); }
        }));
        $$('[data-dp-update]', mount).forEach(btn => btn.addEventListener('click', async () => {
          const nextStatus = btn.dataset.dpStatus;
          const noteInput = $(`#dp-note-${btn.dataset.dpUpdate}`, mount);
          const notes = noteInput?.value.trim() || (nextStatus === 'DELIVERED' ? 'Delivered to customer' : 'Out for delivery');
          try { await api(`/api/orders/${btn.dataset.dpUpdate}/delivery-update`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus, notes }) }); showToast(`Order #${btn.dataset.dpUpdate} marked ${nextStatus}!`); allOrders = (await api('/api/orders')).orders || []; renderOrderMount(); }
          catch (err) { showToast(err.message); }
        }));
        $$('[data-dp-gps]', mount).forEach(btn => btn.addEventListener('click', () => {
          const oid = Number(btn.dataset.dpGps);
          if (!navigator.geolocation) return showToast('Browser GPS unavailable. Type place name & click Send Location Update.');
          if (geoWatchId !== null) {
            navigator.geolocation.clearWatch(geoWatchId);
            geoWatchId = null;
            btn.textContent = '📡 Share Live Rider GPS';
            return showToast('Live GPS sharing stopped.');
          }
          showToast('📡 Sharing live device GPS with Customer...');
          btn.textContent = '📡 Live GPS On (Stop)';
          geoWatchId = navigator.geolocation.watchPosition(
            async (pos) => {
              try {
                const customLabel = $(`#dp-loc-${oid}`, mount)?.value.trim() || 'Rider Live GPS Signal';
                await api(`/api/orders/${oid}/location`, {
                  method: 'POST',
                  body: JSON.stringify({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: customLabel, autoEta: true }),
                });
              } catch {}
            },
            () => {
              geoWatchId = null;
              btn.textContent = '📡 Share Live Rider GPS';
              showToast('GPS permission unavailable — type location name & click Send Location Update.');
            },
            { enableHighAccuracy: true, maximumAge: 3000 }
          );
        }));
        $$('[data-cust-gps]', mount).forEach(btn => btn.addEventListener('click', () => {
          const oid = Number(btn.dataset.custGps);
          if (!navigator.geolocation) return openLiveTracker(oid);
          btn.disabled = true;
          btn.textContent = 'Detecting...';
          navigator.geolocation.getCurrentPosition(
            async (pos) => {
              try {
                await api(`/api/orders/${oid}/customer-location`, {
                  method: 'POST',
                  body: JSON.stringify({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: `Customer Live GPS (±${Math.round(pos.coords.accuracy || 15)}m)` }),
                });
                showToast('🏠 Your live GPS sent to Delivery Boy!');
                allOrders = (await api(ordersApiUrl)).orders || [];
                renderOrderMount();
              } catch (err) {
                showToast(err.message);
                btn.disabled = false;
                btn.textContent = '📍 Send My GPS';
              }
            },
            () => {
              btn.disabled = false;
              btn.textContent = '📍 Send My GPS';
              showToast('GPS unavailable — tap "Real Live Map" -> Drop Pin on Map.');
            },
            { enableHighAccuracy: true, timeout: 10000 }
          );
        }));
        $$('[data-dp-sim]', mount).forEach(btn => btn.addEventListener('click', async () => {
          const oid = Number(btn.dataset.dpSim);
          if (simRouteTimer) { clearInterval(simRouteTimer); simRouteTimer = null; }
          try {
            const t = await api(`/api/orders/${oid}/tracking`);
            let step = 0;
            const totalSteps = 8;
            const labels = ['Picked up from Hub', 'Crossing Main Junction', 'Entering City Sector', '2 km from Customer', '1 km from Customer', 'Entering Customer Street', 'Arriving at Gate', 'At Customer Doorstep'];
            showToast(`🚗 Simulating live movement for Order #${oid}...`);
            simRouteTimer = setInterval(async () => {
              step++;
              const ratio = Math.min(1, step / totalSteps);
              const lat = Number((t.hubLat + (t.destLat - t.hubLat) * ratio).toFixed(5));
              const lng = Number((t.hubLng + (t.destLng - t.hubLng) * ratio).toFixed(5));
              const eta = Math.max(1, Math.round((1 - ratio) * 24));
              try {
                await api(`/api/orders/${oid}/location`, { method: 'POST', body: JSON.stringify({ lat, lng, label: labels[Math.min(labels.length - 1, step - 1)], etaMins: eta }) });
                btn.textContent = `🚗 Moving (${Math.round(ratio * 100)}%)`;
                if (step >= totalSteps) {
                  clearInterval(simRouteTimer);
                  simRouteTimer = null;
                  showToast(`Rider reached Customer Gate for Order #${oid}!`);
                  allOrders = (await api('/api/orders')).orders || [];
                  renderOrderMount();
                }
              } catch {
                clearInterval(simRouteTimer);
                simRouteTimer = null;
              }
            }, 1800);
          } catch (err) { showToast(err.message); }
        }));
        $$('[data-track-live]', mount).forEach(btn => btn.addEventListener('click', () => openLiveTracker(Number(btn.dataset.trackLive))));
        $$('[data-invoice-id]', mount).forEach(btn => btn.addEventListener('click', () => openInvoiceModal(Number(btn.dataset.invoiceId))));
        $$('[data-return-req]', mount).forEach(btn => btn.addEventListener('click', () => {
          const order = allOrders.find(o => o.id === Number(btn.dataset.returnReq));
          if (order) openReturnModal(order);
        }));
        $$('[data-ret-claim]', mount).forEach(btn => btn.addEventListener('click', async () => {
          try { await api(`/api/orders/${btn.dataset.retClaim}/return-claim`, { method: 'POST' }); showToast(`🔁 Reverse pickup claimed for Order #${btn.dataset.retClaim}!`); allOrders = (await api('/api/orders')).orders || []; renderOrderMount(); }
          catch (err) { showToast(err.message); }
        }));
        $$('[data-ret-id]', mount).forEach(btn => btn.addEventListener('click', async () => {
          const oid = Number(btn.dataset.retId);
          const nextSt = btn.dataset.retStatus;
          try { await api(`/api/orders/${oid}/return-update`, { method: 'POST', body: JSON.stringify({ status: nextSt }) }); showToast(nextSt === 'PICKED_UP' ? `📦 Reverse item picked up for Order #${oid}!` : `✅ Return / Replacement completed for Order #${oid}!`); allOrders = (await api('/api/orders')).orders || []; renderOrderMount(); }
          catch (err) { showToast(err.message); }
        }));
        $$('[data-order-status]', mount).forEach(select => select.addEventListener('change', async () => {
          const previous = select.dataset.startStatus;
          try { await api(`/api/orders/${select.dataset.orderStatus}/status`, { method: 'PATCH', body: JSON.stringify({ status: select.value }) }); select.dataset.startStatus = select.value; showToast(`Order #${select.dataset.orderStatus} updated.`); }
          catch (error) { select.value = previous; showToast(error.message); }
        }));
        $$('[data-cancel-order]', mount).forEach(btn => btn.addEventListener('click', async () => {
          try { const res = await api(`/api/orders/${btn.dataset.cancelOrder}/cancel`, { method: 'POST' }); if (typeof res.superCoins === 'number') syncCoins(res.superCoins); if (typeof res.walletBalance === 'number') syncWallet(res.walletBalance); showToast('Order cancelled & stock/wallet restored.'); allOrders = (await api(ordersApiUrl)).orders || []; renderOrderMount(); loadProducts(); }
          catch (err) { showToast(err.message); }
        }));
      };

      const renderOrderMount = () => {
        const mount = $('#orders-list-mount', content);
        if (!mount) return;
        const q = filterText.trim().toLowerCase().replace(/^#/, '');
        const filtered = !q ? allOrders : allOrders.filter(o => {
          const itemsStr = (o.items || []).map(i => `${i.product_id} ${i.title}`).join(' ').toLowerCase();
          const addr = getAddress(o);
          const hay = `${o.id} ${o.status} ${o.return_status || ''} ${o.customer_name || ''} ${addr.name || ''} ${addr.city || ''} ${itemsStr}`.toLowerCase();
          return hay.includes(q);
        });
        mount.innerHTML = orderRowsHTML(filtered, user, isMyPurchases);
        bindOrderActions(mount);
      };

      renderOrderMount();
      $('#orders-filter-input', content)?.addEventListener('input', (e) => {
        filterText = e.target.value;
        renderOrderMount();
      });

      if (isMyPurchases && allOrders.some(o => !['DELIVERED', 'CANCELLED'].includes(o.status) || (o.return_status && o.return_status !== 'COMPLETED'))) {
        ordersPollTimer = setInterval(async () => {
          const mount = $('#orders-list-mount');
          if (!mount) { clearInterval(ordersPollTimer); ordersPollTimer = null; return; }
          const activeEl = document.activeElement;
          if (activeEl && activeEl.id === 'orders-filter-input') return;
          try {
            allOrders = (await api(ordersApiUrl)).orders || [];
            renderOrderMount();
          } catch {}
        }, 4500);
      }
    } else if (tab === 'wallet') {
      const wData = await api('/api/wallet');
      syncWallet(wData.walletBalance);
      const txns = wData.transactions || [];
      content.innerHTML = `
        <div class="wallet-hero-card">
          <div>
            <small>AVAILABLE SHOPNEX WALLET BALANCE</small>
            <strong>${money(wData.walletBalance)}</strong>
            <div style="font-size:11.5px;opacity:0.9;margin-top:4px">Return refunds transferred on behalf of Admin credit here &amp; can be spent 100% on any order.</div>
          </div>
          <button type="button" class="button button-lime" id="wallet-shop-btn">🛍️ Use Balance at Checkout →</button>
        </div>
        <div class="dash-toolbar">
          <div>
            <h3>Wallet Passbook (${txns.length})</h3>
            <p class="dash-subtitle" style="margin:3px 0 0">Every Admin refund &amp; order payment recorded in real time.</p>
          </div>
        </div>
        ${txns.length ? `
          <div class="dash-table-wrap"><table class="dash-table">
            <thead><tr><th>Date</th><th>Type</th><th>Details / Order</th><th>Processed By</th><th>Amount</th><th>Balance</th></tr></thead>
            <tbody>${txns.map(tx => `
              <tr>
                <td style="font-size:10.5px">${formatDate(tx.created_at)}</td>
                <td><span class="status-pill" style="${tx.type === 'CREDIT' ? 'background:#dcfce7;color:#166534' : 'background:#fee2e2;color:#991b1b'}">${tx.type === 'CREDIT' ? '↓ CREDIT' : '↑ DEBIT'}</span></td>
                <td style="font-size:11.5px">${escapeHTML(tx.reason)}${tx.order_id ? ` <small style="color:var(--muted)">(#${tx.order_id})</small>` : ''}</td>
                <td style="font-size:10.5px;color:var(--muted)">${escapeHTML(tx.created_by || 'System')}</td>
                <td class="${tx.type === 'CREDIT' ? 'wallet-txn-credit' : 'wallet-txn-debit'}">${tx.type === 'CREDIT' ? '+' : '−'}${money(tx.amount)}</td>
                <td><strong>${money(tx.balance_after)}</strong></td>
              </tr>`).join('')}</tbody>
          </table></div>` : '<div class="dash-empty">No wallet transactions yet. When Admin refunds a returned product to your wallet, it will appear here!</div>'}
      `;
      $('#wallet-shop-btn', content)?.addEventListener('click', () => { closeOverlay(); $('#deals')?.scrollIntoView({ behavior: 'smooth' }); });
    } else if (tab === 'support') {
      const isMgr = ['manager', 'admin'].includes(user.role);
      const tktRes = await api('/api/support/tickets');
      let tickets = tktRes.tickets || [];
      let activeTicketId = tickets[0]?.id || null;
      let statusFilter = 'ALL';
      let myOrders = [];
      if (!isMgr) {
        try { myOrders = (await api('/api/orders')).orders || []; } catch {}
      }

      const fmtMsgTime = (val) => {
        const raw = String(val || '');
        const norm = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
        const d = new Date(norm);
        return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      };

      content.innerHTML = `
        <div class="dash-toolbar">
          <div>
            <h3>${isMgr ? 'Customer Support Inbox (Manager & Admin)' : 'Customer Support (Admin & Manager)'}</h3>
            <p class="dash-subtitle" style="margin:3px 0 0">${isMgr ? 'View customer queries and reply in real time.' : 'Send any message, order issue, or query directly to SHOPNEX Admin & Manager.'}</p>
          </div>
          ${isMgr ? `
            <select id="sup-filter-sel" style="height:34px;border:1px solid #d0daec;border-radius:8px;padding:0 10px;font-size:11.5px;background:#fff">
              <option value="ALL">All Tickets</option>
              <option value="OPEN">Open</option>
              <option value="IN_PROGRESS">In Progress</option>
              <option value="RESOLVED">Resolved</option>
            </select>
          ` : '<span class="live-badge-mini"><span class="live-pulse-dot"></span> Admin &amp; Manager Live</span>'}
        </div>
        ${!isMgr ? `
          <form class="form-stack support-new-card" id="sup-new-form">
            <strong style="font-size:12.5px">✉️ New Message to Admin &amp; Manager</strong>
            <div class="form-grid">
              <div class="form-field">
                <label for="sup-cat">Topic</label>
                <select id="sup-cat" name="category">
                  <option value="Order Issue">Order Issue</option>
                  <option value="Delivery / OTP">Delivery / OTP Help</option>
                  <option value="Return / Replacement">Return / Replacement</option>
                  <option value="Product Query">Product Question</option>
                  <option value="General">General Feedback</option>
                </select>
              </div>
              <div class="form-field">
                <label for="sup-order">Related Order (Optional)</label>
                <select id="sup-order" name="orderId">
                  <option value="">No specific order</option>
                  ${myOrders.map(o => `<option value="${o.id}">Order #${o.id} · ${money(o.total)} (${escapeHTML(o.status)})</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="form-field">
              <label for="sup-subj">Subject</label>
              <input id="sup-subj" name="subject" required minlength="3" maxlength="120" placeholder="e.g. Need help with my delivery / refund" />
            </div>
            <div class="form-field">
              <label for="sup-msg">Message</label>
              <textarea id="sup-msg" name="message" required minlength="2" maxlength="1000" placeholder="Apna message yahan likhein — Admin aur Manager dono ko milega..."></textarea>
            </div>
            <div style="display:flex;justify-content:flex-end">
              <button type="submit" class="button button-orange" id="sup-create-btn">📨 Send Message to Support →</button>
            </div>
          </form>
        ` : ''}
        <div class="support-grid">
          <div class="support-list" id="sup-ticket-list"></div>
          <div class="support-thread-card" id="sup-thread-box"></div>
        </div>
      `;

      const renderThread = async () => {
        const box = $('#sup-thread-box', content);
        if (!box) return;
        if (!activeTicketId) {
          box.innerHTML = `<div class="dash-empty">${isMgr ? 'Select a customer ticket to reply.' : 'No messages yet. Send a message above to start chatting with Admin & Manager.'}</div>`;
          return;
        }
        try {
          const data = await api(`/api/support/tickets/${activeTicketId}/messages`);
          const t = data.ticket;
          const msgs = data.messages || [];
          box.innerHTML = `
            <div class="support-thread-head">
              <div style="min-width:0">
                <strong>#${t.id} · ${escapeHTML(t.subject)}</strong>
                <div style="font-size:10.5px;color:var(--muted);margin-top:2px">
                  ${isMgr ? `Customer: <strong>${escapeHTML(t.customer_name || '')}</strong> (${escapeHTML(t.customer_email || '')}) · ` : ''}${t.order_id ? `Order #${t.order_id} · ` : ''}${escapeHTML(t.category)}
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px">
                ${isMgr ? `
                  <select id="sup-status-sel" style="height:30px;border:1px solid #cbd5e1;border-radius:7px;font-size:11px;padding:0 8px">
                    ${['OPEN', 'IN_PROGRESS', 'RESOLVED'].map(s => `<option value="${s}" ${t.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                  </select>
                ` : `<span class="status-pill">${escapeHTML(t.status)}</span>`}
              </div>
            </div>
            <div class="support-msgs-scroll" id="sup-msgs-scroll">
              ${msgs.map(m => {
                const staffMsg = ['admin', 'manager'].includes(m.sender_role);
                const roleTag = staffMsg ? (m.sender_role === 'admin' ? '🛡️ Admin' : '🧭 Manager') : '👤 Customer';
                return `
                  <div class="sup-msg ${staffMsg ? 'staff' : 'cust'}">
                    <small>${roleTag} · ${escapeHTML(m.sender_name)} · ${escapeHTML(fmtMsgTime(m.created_at))}</small>
                    <div>${escapeHTML(m.message)}</div>
                  </div>`;
              }).join('')}
            </div>
            <form class="support-reply-form" id="sup-reply-form">
              <input id="sup-reply-input" required maxlength="1000" placeholder="${isMgr ? 'Reply to customer...' : 'Write follow-up message...'}" />
              <button type="submit" class="button button-blue" style="min-height:36px;padding:0 14px">Send →</button>
            </form>
          `;
          const scroller = $('#sup-msgs-scroll', box);
          if (scroller) scroller.scrollTop = scroller.scrollHeight;

          $('#sup-status-sel', box)?.addEventListener('change', async (e) => {
            try {
              await api(`/api/support/tickets/${t.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: e.target.value }) });
              showToast(`Ticket #${t.id} marked ${e.target.value}.`);
              tickets = (await api('/api/support/tickets')).tickets || [];
              renderList();
            } catch (err) { showToast(err.message); }
          });

          $('#sup-reply-form', box)?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const inp = $('#sup-reply-input', box);
            const msg = inp.value.trim();
            if (!msg) return;
            try {
              await api(`/api/support/tickets/${t.id}/messages`, { method: 'POST', body: JSON.stringify({ message: msg }) });
              inp.value = '';
              tickets = (await api('/api/support/tickets')).tickets || [];
              renderList();
              await renderThread();
            } catch (err) { showToast(err.message); }
          });
        } catch (err) {
          box.innerHTML = `<div class="dash-empty">${escapeHTML(err.message)}</div>`;
        }
      };

      const renderList = () => {
        const list = $('#sup-ticket-list', content);
        if (!list) return;
        const filtered = statusFilter === 'ALL' ? tickets : tickets.filter(t => t.status === statusFilter);
        if (!filtered.length) {
          list.innerHTML = '<div class="dash-empty" style="padding:18px">No tickets yet.</div>';
          return;
        }
        list.innerHTML = filtered.map(t => `
          <button type="button" class="sup-ticket-btn ${t.id === activeTicketId ? 'active' : ''}" data-sup-tkt="${t.id}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
              <strong>#${t.id} · ${escapeHTML(isMgr ? (t.customer_name || 'Customer') : t.category)}</strong>
              <span class="status-pill">${escapeHTML(t.status)}</span>
            </div>
            <div style="font-size:11.5px;font-weight:700;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHTML(t.subject)}</div>
            <div style="font-size:10px;color:var(--muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHTML(t.last_message || '')}</div>
          </button>
        `).join('');
        $$('[data-sup-tkt]', list).forEach(btn => btn.addEventListener('click', () => {
          activeTicketId = Number(btn.dataset.supTkt);
          renderList();
          renderThread();
        }));
      };

      $('#sup-filter-sel', content)?.addEventListener('change', (e) => {
        statusFilter = e.target.value;
        renderList();
      });

      $('#sup-new-form', content)?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('#sup-create-btn', content);
        btn.disabled = true;
        const fd = new FormData(e.currentTarget);
        try {
          const res = await api('/api/support/tickets', {
            method: 'POST',
            body: JSON.stringify({
              category: fd.get('category'),
              orderId: fd.get('orderId') || null,
              subject: fd.get('subject'),
              message: fd.get('message'),
            }),
          });
          e.currentTarget.reset();
          showToast('📨 Message sent to Admin & Manager!');
          tickets = (await api('/api/support/tickets')).tickets || [];
          activeTicketId = res.ticket.id;
          renderList();
          await renderThread();
        } catch (err) {
          showToast(err.message);
        } finally {
          btn.disabled = false;
        }
      });

      renderList();
      await renderThread();

      supportPollTimer = setInterval(async () => {
        const box = $('#sup-thread-box');
        if (!box) { clearInterval(supportPollTimer); supportPollTimer = null; return; }
        const active = document.activeElement;
        if (active && ['sup-reply-input', 'sup-msg', 'sup-subj'].includes(active.id)) return;
        try {
          tickets = (await api('/api/support/tickets')).tickets || [];
          renderList();
          if (activeTicketId) await renderThread();
        } catch {}
      }, 4500);
    } else if (tab === 'hubs') {
      const [hubsRes, ordRes] = await Promise.all([api('/api/hubs'), api('/api/orders')]);
      const allOrders = ordRes.orders || [];
      const paintHubsTab = (hubsList) => {
        const readyOrders = allOrders.filter(o => ['CONFIRMED', 'PACKED'].includes(o.status));
        content.innerHTML = `
          <div class="dash-toolbar">
            <div>
              <h3>🏢 Delivery Hubs &amp; Nearest Pickup Finder</h3>
              <p class="dash-subtitle" style="margin:3px 0 0">Admin ke banaye sabhi Pickup Hubs aur aapka sabse nazdeeki (Nearest) Hub yahan dikhta hai.</p>
            </div>
            <button type="button" class="button button-blue" id="dp-find-nearest-hub" style="min-height:36px;padding:0 13px;font-size:11.5px">📍 Find Nearest Hub</button>
          </div>
          ${hubsList.length ? `<div style="display:grid;gap:10px;margin-bottom:16px">${hubsList.map(h => `
            <div class="order-card" style="${h.isNearest ? 'border:2px solid #16a34a;background:#f0fdf4' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <div>
                  <strong>🏢 ${escapeHTML(h.name)}</strong>
                  ${h.isNearest ? '<span class="instant-pill" style="margin-left:6px">⭐ NEAREST HUB</span>' : ''}
                  ${h.distanceKm !== null && h.distanceKm !== undefined ? `<span class="status-pill" style="margin-left:6px">${h.distanceKm} km away</span>` : ''}
                </div>
                <a class="button button-lime" href="https://www.google.com/maps/dir/?api=1&destination=${h.lat},${h.lng}" target="_blank" rel="noopener" style="min-height:32px;padding:0 12px;font-size:11px">🧭 Navigate to Hub ↗</a>
              </div>
              <div style="font-size:11.5px;color:var(--muted);margin-top:4px">📍 ${escapeHTML([h.address, h.city, h.pincode].filter(Boolean).join(', ') || `${h.lat}, ${h.lng}`)}</div>
            </div>`).join('')}</div>` : '<div class="dash-empty" style="margin-bottom:14px">Admin ne abhi koi custom Hub add nahi kiya hai.</div>'}
          <h4 style="margin:0 0 8px;font-size:13px">📦 Parcels Waiting for Pickup at Hubs (${readyOrders.length})</h4>
          ${readyOrders.length ? readyOrders.map(o => `
            <div class="order-card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <strong>Order #${o.id} · ${escapeHTML(o.hub_name || 'Assigned Hub')}</strong>
                <button type="button" class="button button-lime" style="min-height:32px;padding:0 12px;font-size:11px" data-hub-claim="${o.id}">📦 Pick Up from Hub</button>
              </div>
              <div style="font-size:11px;color:var(--muted);margin-top:4px">${escapeHTML(o.hub_address || '')} · ${(o.items || []).map(i => `${escapeHTML(i.title)} ×${i.quantity}`).join(', ')}</div>
            </div>`).join('') : '<div class="dash-empty">No parcels waiting at hubs right now.</div>'}
        `;
        $('#dp-find-nearest-hub', content)?.addEventListener('click', () => {
          if (!navigator.geolocation) return showToast('GPS unavailable on this device.');
          const btn = $('#dp-find-nearest-hub', content);
          btn.disabled = true;
          btn.textContent = 'Finding nearest hub...';
          navigator.geolocation.getCurrentPosition(async (pos) => {
            try {
              api('/api/delivery/heartbeat', {
                method: 'POST',
                body: JSON.stringify({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: 'Rider Online (Hub Finder)' }),
              }).catch(() => {});
              const res = await api(`/api/hubs?lat=${pos.coords.latitude}&lng=${pos.coords.longitude}`);
              paintHubsTab(res.hubs || []);
              showToast('✓ Nearest Hub sorted by your live GPS!');
            } catch (err) { showToast(err.message); btn.disabled = false; btn.textContent = '📍 Find Nearest Hub'; }
          }, () => { btn.disabled = false; btn.textContent = '📍 Find Nearest Hub'; showToast('Location permission denied.'); });
        });
        $$('[data-hub-claim]', content).forEach(b => b.addEventListener('click', async () => {
          try {
            await api(`/api/orders/${b.dataset.hubClaim}/claim`, { method: 'POST' });
            showToast(`📦 Parcel #${b.dataset.hubClaim} picked up from Hub!`);
            openDashboard('orders');
          } catch (err) { showToast(err.message); }
        }));
      };
      paintHubsTab(hubsRes.hubs || []);
    } else if (tab === 'refer') {
      const refData = await api('/api/referrals/me');
      const shareUrl = `${location.origin}/?ref=${encodeURIComponent(refData.referralCode)}`;
      const refs = refData.referrals || [];
      content.innerHTML = `
        <div class="dash-toolbar">
          <div>
            <h3>🎁 Refer &amp; Earn 20% OFF Coupon</h3>
            <p class="dash-subtitle" style="margin:3px 0 0">Apne friend ko invite karein — jab wo aapke link se <strong>naya account create karega</strong>, tabhi aapko <strong>20% OFF</strong> single-use coupon milega.</p>
          </div>
          <span class="status-pill" style="background:#dcfce7;color:#166534">${(refData.availableCoupons || []).length} Unused Coupon(s)</span>
        </div>
        <div class="refer-card" style="margin-bottom:14px">
          <div class="refer-copy">
            <div style="font-size:11px;font-weight:800;color:#14532d">YOUR REFERRAL CODE: <code>${escapeHTML(refData.referralCode)}</code></div>
            <div class="refer-link-row" style="margin-top:8px">
              <code>${escapeHTML(shareUrl)}</code>
              <button type="button" class="button button-blue" id="dash-copy-ref" style="min-height:34px;padding:0 12px;font-size:11.5px">📋 Copy Link</button>
              <a class="button button-lime" href="https://wa.me/?text=${encodeURIComponent(`SHOPNEX par 3D shopping try karo! Mere link se naya account banao: ${shareUrl}`)}" target="_blank" rel="noopener" style="min-height:34px;padding:0 12px;font-size:11.5px">💬 WhatsApp</a>
            </div>
          </div>
        </div>
        <h4 style="margin:0 0 8px;font-size:13px">Your Referral Rewards (${refs.length})</h4>
        ${refs.length ? `<div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>Friend</th><th>Coupon Code</th><th>Discount</th><th>Status</th><th>Action</th></tr></thead><tbody>${refs.map(r => `<tr><td><strong>${escapeHTML(r.friend_name || 'Friend')}</strong></td><td><code>${escapeHTML(r.coupon_code)}</code></td><td>${Number(r.discount_pct || 20)}% OFF (Max ₹${Number(r.max_discount || 2000)})</td><td><span class="status-pill" style="background:${r.is_used ? '#f1f5f9;color:#64748b' : '#dcfce7;color:#166534'}">${r.is_used ? 'USED' : 'READY TO USE'}</span></td><td>${r.is_used ? '—' : `<button type="button" class="danger-link" data-dash-copy-c="${escapeHTML(r.coupon_code)}">Copy Code</button>`}</td></tr>`).join('')}</tbody></table></div>` : '<div class="dash-empty">Abhi tak kisi ne aapke referral link se naya account nahi banaya hai. Link share karein!</div>'}
      `;
      $('#dash-copy-ref')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(shareUrl); } catch {}
        showToast('🎁 Referral link copied!');
      });
      $$('[data-dash-copy-c]', content).forEach(b => b.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(b.dataset.dashCopyC); } catch {}
        showToast(`🎟️ Coupon ${b.dataset.dashCopyC} copied! Checkout par apply karein.`);
      }));
    } else if (tab === 'people') {
      const result = await api('/api/users');
      content.innerHTML = `<h3>People &amp; Access</h3><p class="dash-subtitle">Assign customer, seller, or manager roles.</p><div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>Name</th><th>Email</th><th>Joined</th><th>Role</th><th>Status</th></tr></thead><tbody>${result.users.map(person => `<tr><td><strong>${escapeHTML(person.name)}</strong></td><td>${escapeHTML(person.email)}</td><td>${formatDate(person.created_at)}</td><td>${person.role === 'admin' ? 'Admin' : `<select data-user-role="${person.id}"><option value="customer" ${person.role === 'customer' ? 'selected' : ''}>Customer</option><option value="seller" ${person.role === 'seller' ? 'selected' : ''}>Seller</option><option value="manager" ${person.role === 'manager' ? 'selected' : ''}>Manager</option></select>`}</td><td><span class="status-pill">ACTIVE</span></td></tr>`).join('')}</tbody></table></div>`;
      $$('[data-user-role]', content).forEach(select => select.addEventListener('change', async () => {
        try { await api(`/api/users/${select.dataset.userRole}/role`, { method: 'PATCH', body: JSON.stringify({ role: select.value }) }); showToast('Role updated.'); }
        catch (error) { showToast(error.message); openDashboard('people'); }
      }));
    } else {
      let draftAvatar = user.avatar || '';
      const addr = user.address || {};
      content.innerHTML = `
        <div class="dash-toolbar">
          <div>
            <h3>Edit My Profile</h3>
            <p class="dash-subtitle" style="margin:3px 0 0">Update your photo, name, phone, Gmail &amp; saved delivery address.</p>
          </div>
          <span class="status-pill" style="background:#fff4d9;color:#9a5b00">🪙 ${state.superCoins} SuperCoins</span>
        </div>
        <form class="form-stack profile-edit-card" id="profile-form">
          <div class="profile-avatar-row">
            <div id="profile-avatar-preview">${userAvatarHTML(user, 72)}</div>
            <div class="profile-avatar-actions">
              <strong>Profile Picture</strong>
              <small>Choose a photo from your phone or PC (auto-optimized).</small>
              <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
                <input type="file" id="prof-avatar-file" accept="image/*" hidden />
                <button type="button" class="button button-blue" id="prof-upload-btn" style="min-height:33px;padding:0 12px;font-size:11px">📷 Upload Photo</button>
                <button type="button" class="button button-outline" id="prof-remove-avatar" style="min-height:33px;padding:0 12px;font-size:11px">Remove Photo</button>
              </div>
            </div>
          </div>
          <div class="form-grid">
            <div class="form-field">
              <label for="prof-name">Full Name</label>
              <input id="prof-name" name="name" required minlength="2" maxlength="100" value="${escapeHTML(user.name)}" placeholder="Your full name" />
            </div>
            <div class="form-field">
              <label for="prof-phone">Mobile Number</label>
              <input id="prof-phone" name="phone" type="tel" maxlength="24" value="${escapeHTML(user.phone || '')}" placeholder="+91 98765 43210" />
            </div>
          </div>
          <div class="form-field">
            <label for="prof-email">Gmail / Email Address</label>
            <input id="prof-email" name="email" type="email" required maxlength="180" value="${escapeHTML(user.email)}" placeholder="yourname@gmail.com" />
          </div>
          <div class="form-field">
            <label for="prof-line1">Delivery Address (House / Street / Locality)</label>
            <input id="prof-line1" name="line1" maxlength="180" value="${escapeHTML(addr.line1 || '')}" placeholder="Flat no., building, street, landmark" />
          </div>
          <div class="form-grid">
            <div class="form-field">
              <label for="prof-city">City</label>
              <input id="prof-city" name="city" maxlength="80" value="${escapeHTML(addr.city || '')}" placeholder="e.g. Indore" />
            </div>
            <div class="form-field">
              <label for="prof-state">State</label>
              <input id="prof-state" name="state" maxlength="80" value="${escapeHTML(addr.state || '')}" placeholder="e.g. Madhya Pradesh" />
            </div>
          </div>
          <div class="form-grid">
            <div class="form-field">
              <label for="prof-pin">PIN Code</label>
              <input id="prof-pin" name="pincode" maxlength="12" value="${escapeHTML(addr.pincode || '')}" placeholder="e.g. 452001" />
            </div>
            <div class="form-field">
              <label for="prof-avatar-url">Or Image URL (Optional)</label>
              <input id="prof-avatar-url" type="url" value="${draftAvatar.startsWith('http') ? escapeHTML(draftAvatar) : ''}" placeholder="https://..." />
            </div>
          </div>
          <div class="form-error" id="profile-error"></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between;align-items:center">
            <button class="button button-orange" type="submit" id="prof-save-btn">💾 Save Profile Changes →</button>
            <button class="button button-outline" type="button" id="dash-sign-out" style="color:#c62828">Sign Out ↗</button>
          </div>
        </form>
      `;

      const updatePreview = (nextAvatar) => {
        draftAvatar = nextAvatar;
        const preview = $('#profile-avatar-preview', content);
        if (preview) preview.innerHTML = userAvatarHTML({ ...user, name: $('#prof-name', content)?.value || user.name, avatar: draftAvatar }, 72);
      };

      $('#prof-upload-btn', content)?.addEventListener('click', () => $('#prof-avatar-file', content)?.click());
      $('#prof-avatar-file', content)?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const dataUrl = await compressAvatarFile(file);
          updatePreview(dataUrl);
          const urlInput = $('#prof-avatar-url', content);
          if (urlInput) urlInput.value = '';
          showToast('Photo ready — click Save Profile Changes.');
        } catch (err) {
          showToast(err.message);
        }
      });
      $('#prof-remove-avatar', content)?.addEventListener('click', () => {
        const urlInput = $('#prof-avatar-url', content);
        if (urlInput) urlInput.value = '';
        updatePreview('');
      });
      $('#prof-avatar-url', content)?.addEventListener('input', (e) => {
        const v = e.target.value.trim();
        if (v.startsWith('http://') || v.startsWith('https://')) updatePreview(v);
        else if (!v && draftAvatar.startsWith('http')) updatePreview('');
      });

      $('#profile-form', content)?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('#profile-error', content);
        const btn = $('#prof-save-btn', content);
        errEl.textContent = '';
        btn.disabled = true;
        btn.textContent = 'Saving...';
        const fd = new FormData(e.currentTarget);
        const payload = {
          name: String(fd.get('name') || '').trim(),
          phone: String(fd.get('phone') || '').trim(),
          email: String(fd.get('email') || '').trim(),
          avatar: draftAvatar,
          address: {
            line1: String(fd.get('line1') || '').trim(),
            city: String(fd.get('city') || '').trim(),
            state: String(fd.get('state') || '').trim(),
            pincode: String(fd.get('pincode') || '').trim(),
          },
        };
        try {
          const res = await api('/api/auth/profile', { method: 'PATCH', body: JSON.stringify(payload) });
          state.user = res.user;
          renderHeaderAccount(res.user);
          if (res.user.address?.pincode && res.user.address?.city) {
            state.pincode = { pincode: res.user.address.pincode, city: res.user.address.city, etaText: 'Delivery by Tomorrow' };
            localStorage.setItem('shopnex-pincode', JSON.stringify(state.pincode));
            renderPincodeHeader();
  const urlRef = new URLSearchParams(location.search).get('ref');
  if (urlRef && /^[A-Za-z0-9_-]{3,40}$/.test(urlRef.trim())) {
    localStorage.setItem('shopnex-ref', urlRef.trim().toUpperCase());
  }
  renderReferSection();
          }
          showToast('Profile saved successfully! ✓');
          openDashboard('account');
        } catch (err) {
          errEl.textContent = err.message;
          btn.disabled = false;
          btn.textContent = '💾 Save Profile Changes →';
        }
      });
      $('#dash-sign-out', content)?.addEventListener('click', () => { clearSession(); closeOverlay(); showToast('Signed out.'); });
    }
  } catch (error) { content.innerHTML = `<div class="dash-empty">${escapeHTML(error.message)}</div>`; }
}

function openProductForm(product = null) {
  const editing = Boolean(product);
  const isSellerUser = state.user?.role === 'seller';
  const restrictedCat = (isSellerUser && state.user?.allowedCategory) ? state.user.allowedCategory : '';
  const catChoices = restrictedCat ? [restrictedCat] : ['Mobiles & Tech','Electronics','Fashion','Beauty','Home & Living','Books & Media','Sports','Medical & Pharmacy'];
  const defaultModel = product?.model3d || (restrictedCat === 'Medical & Pharmacy' ? 'medicine' : 'tshirt');
  const existingImgs = Array.isArray(product?.images) && product.images.length ? product.images : (product?.image ? [product.image] : []);
  const slotVals = [0, 1, 2, 3, 4].map(i => existingImgs[i] || '');
  showOverlay(`<section class="modal" role="dialog" aria-modal="true" aria-label="${editing ? 'Edit' : 'Add'} product"><div class="modal-head"><div><div class="modal-kicker">3D CATALOG STUDIO</div><h2>${editing ? 'Edit Product' : 'Add New 3D Product'}</h2></div><button class="close-button" aria-label="Close">×</button></div><div class="modal-body">${restrictedCat ? `<div style="margin-bottom:10px;padding:9px 12px;border-radius:8px;background:#eff6ff;border:1px solid #93c5fd;font-size:11.5px;color:#1e3a8a">💊 <strong>Medical Seller Account:</strong> Aap sirf <strong>${escapeHTML(restrictedCat)}</strong> ke products hi add/edit kar sakte hain.</div>` : ''}${isSellerUser ? '<div style="margin-bottom:12px;padding:9px 12px;border-radius:8px;background:#fffbeb;border:1px solid #fcd34d;font-size:11.5px;color:#92400e">⏳ <strong>Admin Verification:</strong> Product add ya edit karne par pehle Admin ko dikhega — Admin verify karke live list karega.</div>' : ''}<form class="form-stack" id="product-form"><div class="form-grid"><div class="form-field"><label for="prod-title">Product name</label><input id="prod-title" name="title" required maxlength="120" value="${escapeHTML(product?.title || '')}" /></div><div class="form-field"><label for="prod-brand">Brand</label><input id="prod-brand" name="brand" maxlength="60" value="${escapeHTML(product?.brand || 'SHOPNEX')}" /></div></div><div class="form-field"><label for="prod-description">Description</label><textarea id="prod-description" name="description" required maxlength="1200">${escapeHTML(product?.description || '')}</textarea></div><div class="form-grid"><div class="form-field"><label for="prod-category">Category</label><select id="prod-category" name="category" required>${catChoices.map(category => `<option ${(product?.category || restrictedCat) === category ? 'selected' : ''}>${category}</option>`).join('')}</select></div><div class="form-field"><label for="prod-model3d">3D Model Geometry (Last Slide in Product)</label><select name="model3d" id="prod-model3d">${renderModel3dOptions(defaultModel, restrictedCat)}</select></div></div><div class="form-grid"><div class="form-field"><label for="prod-price">Price (₹)</label><input id="prod-price" name="price" type="number" min="0" step="1" required value="${product?.price ?? ''}" /></div><div class="form-field"><label for="prod-mrp">MRP (₹)</label><input id="prod-mrp" name="mrp" type="number" min="0" step="1" required value="${product?.mrp ?? ''}" /></div></div><div class="form-grid"><div class="form-field"><label for="prod-stock">Stock</label><input id="prod-stock" name="stock" type="number" min="0" step="1" required value="${product?.stock ?? 10}" /></div><div class="form-field"><label for="prod-badge">Badge</label><input id="prod-badge" name="badge" maxlength="30" value="${escapeHTML(product?.badge || '')}" placeholder="NEW, BESTSELLER..." /></div></div><div class="form-field"><label for="prod-variants">Size / Storage Variants (Comma-separated, e.g. S, M, L, XL or 128GB, 256GB)</label><input id="prod-variants" name="variants" value="${escapeHTML(Array.isArray(product?.variants) ? product.variants.join(', ') : '')}" placeholder="Optional: S, M, L, XL" /></div><div class="form-grid"><label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;cursor:pointer"><input type="checkbox" name="isInstant" ${product?.is_instant ? 'checked' : ''} /> ⚡ 15-Min Instant Delivery</label><label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;cursor:pointer"><input type="checkbox" name="requiresRx" ${product?.requires_rx ? 'checked' : ''} /> ℞ Requires Rx Prescription</label></div><div class="form-field"><label for="prod-inst-mins">Instant ETA (Minutes)</label><input id="prod-inst-mins" name="instantMins" type="number" min="5" max="60" value="${Number(product?.instant_mins || 15)}" /></div><div class="form-field"><label>Product Real Photos (1 Required + Up to 4 More — Paste URL or Upload Photo)</label><div class="img-slots-wrap">${slotVals.map((val, idx) => `<div class="img-slot-row"><img class="img-slot-thumb" data-slot-preview="${idx}" src="${escapeHTML(val || '/favicon.svg?v=20261219-logo3')}" alt="" /><input name="imgSlot${idx}" data-slot-input="${idx}" ${idx === 0 ? 'required' : ''} value="${escapeHTML(val)}" placeholder="${idx === 0 ? 'Photo 1 (Main Real Photo URL or Upload)...' : `Photo ${idx + 1} (Optional URL or Upload)...`}" /><input type="file" accept="image/*" hidden data-slot-file="${idx}" /><button type="button" class="img-slot-upload" data-slot-pick="${idx}">📷 Upload</button></div>`).join('')}</div></div><div class="form-error" id="product-error"></div><button class="button button-lime full-button" type="submit">${isSellerUser ? (editing ? 'Save & Send for Admin Review' : 'Submit for Admin Approval') : (editing ? 'Save Changes' : 'Publish 3D Product')} →</button></form></div></section>`, true);
  $$('[data-slot-input]').forEach(inp => inp.addEventListener('input', () => {
    const idx = inp.dataset.slotInput;
    const prev = $(`[data-slot-preview="${idx}"]`);
    if (prev) prev.src = inp.value.trim() || '/favicon.svg?v=20261219-logo3';
  }));
  $$('[data-slot-pick]').forEach(btn => btn.addEventListener('click', () => $(`[data-slot-file="${btn.dataset.slotPick}"]`)?.click()));
  $$('[data-slot-file]').forEach(fileInp => fileInp.addEventListener('change', async () => {
    const file = fileInp.files?.[0];
    if (!file) return;
    const idx = fileInp.dataset.slotFile;
    try {
      const dataUrl = await compressProductPhotoFile(file);
      const inp = $(`[data-slot-input="${idx}"]`);
      const prev = $(`[data-slot-preview="${idx}"]`);
      if (inp) inp.value = dataUrl;
      if (prev) prev.src = dataUrl;
    } catch (err) { $('#product-error').textContent = err.message; }
  }));
  $('#product-form').addEventListener('submit', async event => {
    event.preventDefault(); const button = $('#product-form button[type="submit"]'); button.disabled = true;
    const fd = Object.fromEntries(new FormData(event.currentTarget).entries());
    const images = [0, 1, 2, 3, 4].map(i => (fd[`imgSlot${i}`] || '').trim()).filter(Boolean);
    const body = { ...fd, images, image: images[0] || '', variants: String(fd.variants || '').split(',').map(v => v.trim()).filter(Boolean), price: Number(fd.price), mrp: Number(fd.mrp), stock: Number(fd.stock), isInstant: Boolean(fd.isInstant), requiresRx: Boolean(fd.requiresRx), instantMins: Number(fd.instantMins || 15) };
    try {
      const res = await api(editing ? `/api/products/${product.id}` : '/api/products', { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
      showToast(res.approvalStatus === 'PENDING' ? '⏳ Product submitted for Admin approval!' : (editing ? 'Product updated.' : 'Product is live with 3D view!')); openDashboard('products'); loadProducts();
    } catch (error) { $('#product-error').textContent = error.message; button.disabled = false; }
  });
}

function renderSearchSuggestions(term) {
  const box = $('#search-dropdown');
  if (!box) return;
  const q = term.trim().toLowerCase();
  if (!q) { box.hidden = true; box.innerHTML = ''; return; }
  const matches = [...state.catalog.values()]
    .filter(p => `${p.title} ${p.brand} ${p.category}`.toLowerCase().includes(q))
    .slice(0, 6);
  if (!matches.length) {
    box.innerHTML = `<div class="search-sug-head">No direct matches for "${escapeHTML(term)}" — press Enter to search all</div>`;
    box.hidden = false;
    return;
  }
  box.innerHTML = `
    <div class="search-sug-head">MATCHING 3D PRODUCTS</div>
    ${matches.map(p => `
      <button type="button" class="search-sug-item" data-sug-id="${p.id}">
        <img src="${escapeHTML(p.image)}" alt="" />
        <div class="search-sug-meta">
          <strong>${escapeHTML(p.title)}</strong>
          <small>in ${escapeHTML(p.category)} · ◈ 3D Preview</small>
        </div>
        <span class="search-sug-price">${money(p.price)}</span>
      </button>`).join('')}
  `;
  box.hidden = false;
  $$('[data-sug-id]', box).forEach(btn => btn.addEventListener('click', () => {
    box.hidden = true;
    openProduct(Number(btn.dataset.sugId), '3d');
  }));
}

function bindStaticEvents() {
  $('#account-button').addEventListener('click', openAccount);
  $('#hero-login-cta')?.addEventListener('click', () => state.user ? openAccount() : openAuth('login'));
  $('#footer-login')?.addEventListener('click', () => openAuth('login'));
  $('#orders-shortcut')?.addEventListener('click', () => state.user ? openDashboard(myOrdersTab()) : openAuth('login'));
  $('#header-pincode-btn')?.addEventListener('click', openPincodeModal);
  $('#notif-bell-btn')?.addEventListener('click', openNotificationsModal);
  $('#wallet-chip')?.addEventListener('click', () => state.user ? openDashboard('wallet') : openAuth('login'));
  $('#supercoin-chip')?.addEventListener('click', () => showToast(`🪙 You have ${state.superCoins} SuperCoins! Post reviews or place orders to earn more.`));
  $('#wishlist-button').addEventListener('click', openWishlist);
  $('#cart-button').addEventListener('click', openCart);
  $('#seller-link').addEventListener('click', () => {
    if (state.user?.role === 'delivery') return openDashboard('orders');
    return state.user && ['seller','manager','admin'].includes(state.user.role) ? openDashboard('overview') : openSellerInfo();
  });
  $('#footer-seller').addEventListener('click', openSellerInfo);
  $('#mob-nav-home')?.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  $('#mob-nav-cats')?.addEventListener('click', () => $('#deals').scrollIntoView({ behavior: 'smooth' }));
  $('#mob-nav-cart')?.addEventListener('click', openCart);
  $('#mob-nav-orders')?.addEventListener('click', () => state.user ? openDashboard(myOrdersTab()) : openAuth('login'));
  $('#mob-nav-account')?.addEventListener('click', openAccount);
  $('#install-app-btn')?.addEventListener('click', async () => {
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (isStandalone) {
      showToast('✅ SHOPNEX App is already installed on this device!');
      return;
    }
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice.outcome === 'accepted') showToast('Installing SHOPNEX App on your device 📲');
      return;
    }
    let phoneUrl = location.origin;
    let lanUrls = [];
    try {
      const net = await api('/api/network-info');
      lanUrls = net.lanUrls || [];
      if (['localhost', '127.0.0.1'].includes(location.hostname) && lanUrls.length) phoneUrl = lanUrls[0];
    } catch {}
    const isHttpLan = location.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(location.hostname);
    showOverlay(`
      <section class="modal" role="dialog" aria-modal="true" aria-label="Install SHOPNEX on phone">
        <div class="modal-head">
          <div style="display:flex;align-items:center;gap:12px">
            <img src="/icon-192.png?v=20261219-logo3" alt="SHOPNEX App" style="width:46px;height:46px;border-radius:12px;box-shadow:0 6px 16px rgba(40,116,240,0.28)" />
            <div><div class="modal-kicker">INSTALL AS PHONE APP (PWA)</div><h2>Install SHOPNEX on Phone</h2></div>
          </div>
          <button class="close-button" aria-label="Close">×</button>
        </div>
        <div class="modal-body">
          <div class="order-card" style="background:#f3f7ff;border-color:#cfe0ff">
            <strong style="color:var(--blue)">📶 Phone Wi-Fi Link (Same Wi-Fi / Hotspot)</strong>
            <div style="display:flex;gap:8px;align-items:center;margin-top:7px;flex-wrap:wrap">
              <code id="phone-lan-url" style="flex:1;min-width:170px;background:#fff;border:1px solid #d5e2fa;padding:7px 10px;border-radius:7px;font-size:12px;font-weight:800;word-break:break-all">${escapeHTML(phoneUrl)}</code>
              <button type="button" class="button button-blue" id="copy-phone-url" style="min-height:34px;padding:0 12px;font-size:11px">📋 Copy Link</button>
            </div>
            ${['localhost', '127.0.0.1'].includes(location.hostname) ? '<small style="display:block;color:#b45309;font-weight:700;margin-top:6px">⚠️ Phone par localhost:3000 nahi chalega — upar wala Wi-Fi IP link phone me kholein!</small>' : ''}
          </div>
          ${isHttpLan ? `
            <div class="order-card" style="background:#fffbeb;border-color:#fde68a">
              <strong style="color:#92400e">💡 Why "Install App" hides on http:// Wi-Fi IP:</strong>
              <div style="font-size:11.5px;color:#5b4a20;margin-top:4px;line-height:1.55">
                Android Chrome full WebAPK install sirf <strong>HTTPS</strong> ya allowed origin par deta hai. Do fast tarike hain:
              </div>
            </div>
          ` : ''}
          <div class="order-card">
            <strong>🤖 Android (Chrome) — Option 1 (Instant, No Settings)</strong>
            <div style="font-size:11.5px;color:var(--muted);margin-top:4px;line-height:1.55">Phone Chrome me <strong>${escapeHTML(phoneUrl)}</strong> kholein → top-right <strong>⋮ (3 dots)</strong> → <strong>"Add to Home screen"</strong> → <strong>"Install" / "Create shortcut"</strong>.</div>
          </div>
          <div class="order-card">
            <strong>⚡ Android (Chrome) — Option 2 (Full Native App Mode)</strong>
            <div style="font-size:11.5px;color:var(--muted);margin-top:4px;line-height:1.55">Phone Chrome address bar me <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code> kholein → <strong>Enabled</strong> karein → box me <code>${escapeHTML(phoneUrl)}</code> daal kar <strong>Relaunch</strong> karein → ab genuine <strong>"Install app"</strong> popup aa jayega!</div>
          </div>
          <div class="order-card">
            <strong>🍎 iPhone / iPad (Safari)</strong>
            <div style="font-size:11.5px;color:var(--muted);margin-top:4px">Safari me <strong>${escapeHTML(phoneUrl)}</strong> kholein → <strong>Share (⬆️)</strong> → <strong>"Add to Home Screen"</strong>.</div>
          </div>
          <button class="button button-lime full-button" id="close-install-guide">Got it →</button>
        </div>
      </section>
    `, true);
    $('#copy-phone-url')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(phoneUrl); showToast('Phone Wi-Fi Link copied! Paste it on your phone browser.'); }
      catch { showToast(`Open ${phoneUrl} on your phone`); }
    });
    $('#close-install-guide')?.addEventListener('click', () => closeOverlay());
  });

  const searchInput = $('#search-input');
  $('#search-form').addEventListener('submit', event => {
    event.preventDefault();
    $('#search-dropdown').hidden = true;
    state.query = searchInput.value.trim();
    state.category = '';
    const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
    $('#deals').scrollIntoView({ behavior: 'smooth' });
  });
  searchInput.addEventListener('input', () => {
    renderSearchSuggestions(searchInput.value);
    clearTimeout(productLoadTimer);
    productLoadTimer = setTimeout(() => { state.query = searchInput.value.trim(); state.category = ''; loadProducts(); }, 280);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) $('#search-dropdown').hidden = true;
  });

  $('#sort-select').addEventListener('change', event => { state.sort = event.target.value; renderProducts(); });
  $('#clear-filter').addEventListener('click', resetFilters);
  $('#clear-all-filters')?.addEventListener('click', resetFilters);
  $('#mobile-filter-toggle')?.addEventListener('click', () => $('#filter-sidebar').classList.toggle('open'));

  const priceRange = $('#filter-price-range');
  priceRange?.addEventListener('input', () => {
    const val = Number(priceRange.value);
    state.filters.maxPrice = val;
    $('#filter-price-value').textContent = val >= 85000 ? 'Any price' : `Up to ${money(val)}`;
    renderProducts();
  });
  $$('#quick-price-chips button').forEach(btn => btn.addEventListener('click', () => {
    const val = Number(btn.dataset.maxPrice);
    state.filters.maxPrice = val;
    priceRange.value = val;
    $('#filter-price-value').textContent = val >= 85000 ? 'Any price' : `Up to ${money(val)}`;
    renderProducts();
  }));
  $$('input[name="rating-filter"]').forEach(r => r.addEventListener('change', () => { state.filters.minRating = Number(r.value); renderProducts(); }));
  $$('input[name="discount-filter"]').forEach(r => r.addEventListener('change', () => { state.filters.minDiscount = Number(r.value); renderProducts(); }));
  $('#filter-assured')?.addEventListener('change', (e) => { state.filters.assuredOnly = e.target.checked; renderProducts(); });
  $('#filter-instock')?.addEventListener('change', (e) => { state.filters.inStockOnly = e.target.checked; renderProducts(); });
  $('#filter-instant')?.addEventListener('change', (e) => {
    state.filters.instantOnly = e.target.checked;
    if (e.target.checked && state.category === 'Medical & Pharmacy') {
      state.category = '';
      const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
      return;
    }
    renderNavigation();
    renderProducts();
  });
  $('#btn-detect-instant-gps')?.addEventListener('click', () => {
    const btn = $('#btn-detect-instant-gps');
    if (!navigator.geolocation) {
      checkInstantZone({ pincode: state.pincode?.pincode || '452001' });
      return showToast('Browser GPS unavailable — checked by PIN code.');
    }
    btn.disabled = true;
    btn.textContent = 'Detecting 2 km zone...';
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const z = await checkInstantZone({ lat: Number(pos.coords.latitude.toFixed(6)), lng: Number(pos.coords.longitude.toFixed(6)) });
        btn.disabled = false;
        btn.textContent = z.available ? `✓ ${z.distanceKm} km (In Zone)` : `⚠️ ${z.distanceKm} km (>2 km)`;
      },
      () => {
        btn.disabled = false;
        btn.textContent = '📍 Check My 2 km Zone';
        showToast('Location permission denied — please allow GPS to check 2 km Instant zone.');
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });
  $('#btn-filter-instant')?.addEventListener('click', () => {
    state.category = '';
    state.filters.instantOnly = true;
    const cb = $('#filter-instant');
    if (cb) cb.checked = true;
    const urlPid = Number(new URLSearchParams(location.search).get('product') || 0);
  if (urlPid > 0) {
    loadProducts().then(() => { if (state.catalog.has(urlPid)) openProduct(urlPid); });
  } else {
    loadProducts();
  }
    $('#deals')?.scrollIntoView({ behavior: 'smooth' });
  });
  $('#btn-open-medical')?.addEventListener('click', () => {
    state.filters.instantOnly = false;
    const cb = $('#filter-instant');
    if (cb) cb.checked = false;
    selectCategory('Medical & Pharmacy');
    $('#deals')?.scrollIntoView({ behavior: 'smooth' });
  });

  $('#newsletter-form').addEventListener('submit', event => { event.preventDefault(); event.currentTarget.reset(); showToast('Subscribed to Big 3D Drop alerts ✦'); });
  initShoppingAssistant();
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeOverlay();
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); searchInput.focus(); }
  });
}

function initShoppingAssistant() {
  const fab = $('#ai-fab-btn');
  const drawer = $('#ai-chat-drawer');
  const closeBtn = $('#ai-chat-close');
  const msgs = $('#ai-chat-msgs');
  const form = $('#ai-chat-form');
  const input = $('#ai-chat-input');
  if (!fab || !drawer || !msgs || !form) return;

  const appendMsg = (role, html) => {
    const div = document.createElement('div');
    div.className = `ai-msg ${role}`;
    div.innerHTML = html;
    msgs.appendChild(div);
    msgs.scrollTop = msgs.scrollHeight;
  };

  if (!msgs.children.length) {
    appendMsg('bot', `Namaste! Main hoon <strong>SHOPNEX AI</strong> ✨<br/>Mujhse kuch bhi pooch sakte ho — jaise <em>"₹5,000 ke andar best smartwatch dikhao"</em>.`);
  }

  const toggleDrawer = (open) => {
    drawer.hidden = !open;
    fab.hidden = open;
    if (open) setTimeout(() => input?.focus(), 60);
  };
  fab.addEventListener('click', () => toggleDrawer(true));
  closeBtn?.addEventListener('click', () => toggleDrawer(false));

  const sendQuery = async (q) => {
    const clean = String(q || '').trim();
    if (!clean) return;
    appendMsg('user', escapeHTML(clean));
    if (input) input.value = '';
    const typing = document.createElement('div');
    typing.className = 'ai-msg bot';
    typing.textContent = 'Searching 3D catalog...';
    msgs.appendChild(typing);
    msgs.scrollTop = msgs.scrollHeight;

    try {
      const res = await api('/api/assistant/chat', { method: 'POST', body: JSON.stringify({ message: clean }) });
      typing.remove();
      const cardsHtml = (res.products || []).map(p => {
        state.catalog.set(p.id, p);
        const off = p.mrp > p.price ? Math.round(((p.mrp - p.price) / p.mrp) * 100) : 0;
        return `
          <div class="ai-prod-card">
            <img src="${escapeHTML(p.image)}" alt="" />
            <div class="ai-prod-info">
              <strong>${escapeHTML(p.title)}</strong>
              <div class="ai-prod-meta"><b>${money(p.price)}</b> ${off ? `<span>${off}% off</span>` : ''} · ★ ${Number(p.rating).toFixed(1)}</div>
              <div class="ai-prod-btns">
                <button type="button" data-ai-view="${p.id}">◈ 3D</button>
                <button type="button" data-ai-ar="${p.id}">📷 AR</button>
                <button type="button" class="ai-add-btn" data-ai-add="${p.id}" ${p.stock < 1 ? 'disabled' : ''}>+ Cart</button>
              </div>
            </div>
          </div>`;
      }).join('');
      const quickHtml = res.quickAction
        ? `<div style="margin-top:8px"><button type="button" class="button button-blue" style="min-height:30px;padding:0 11px;font-size:11px" data-ai-act="${escapeHTML(res.quickAction.action)}">${escapeHTML(res.quickAction.label)}</button></div>`
        : '';
      appendMsg('bot', `<div>${escapeHTML(res.reply).replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')}</div>${cardsHtml ? `<div class="ai-prod-list">${cardsHtml}</div>` : ''}${quickHtml}`);

      $$('[data-ai-view]', msgs).forEach(b => b.onclick = () => openProduct(Number(b.dataset.aiView), '3d'));
      $$('[data-ai-ar]', msgs).forEach(b => b.onclick = () => openProduct(Number(b.dataset.aiAr), 'ar'));
      $$('[data-ai-add]', msgs).forEach(b => b.onclick = () => addToCart(Number(b.dataset.aiAdd)));
      $$('[data-ai-act]', msgs).forEach(b => b.onclick = () => {
        if (b.dataset.aiAct === 'orders') state.user ? openDashboard(myOrdersTab()) : openAuth('login');
        if (b.dataset.aiAct === 'support') state.user ? openDashboard('support') : openAuth('login');
      });
    } catch (err) {
      typing.textContent = err.message;
    }
  };

  $$('[data-ai-q]').forEach(btn => btn.addEventListener('click', () => sendQuery(btn.dataset.aiQ)));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    sendQuery(input?.value || '');
  });
}

function openSellerInfo() {
  showOverlay(`<section class="modal" role="dialog" aria-modal="true" aria-label="Staff & Seller Portal"><div class="modal-head"><div><div class="modal-kicker">SHOPNEX PARTNER PORTAL</div><h2>Seller, Manager &amp; Delivery Login</h2></div><button class="close-button" aria-label="Close">×</button></div><div class="modal-body"><p style="font-size:12.5px;color:var(--muted);line-height:1.7">Seller, Manager, and Delivery Partner accounts are created directly by your SHOPNEX Administrator. Sign in with the Email ID and Password assigned to you to access your workspace.</p><div class="order-card"><strong>Have your partner credentials?</strong><div style="font-size:11px;color:var(--muted);margin-top:4px">Sign in with your Seller, Manager, or Delivery Partner ID to open your Hub.</div></div><div style="display:flex;gap:10px;margin-top:15px"><button class="button button-orange full-button" id="seller-signin">Partner / Staff Sign In →</button></div></div></section>`, true);
  $('#seller-signin').addEventListener('click', () => openAuth('login'));
}

init();
