// Lightweight Web Mercator Real Street Map (OpenStreetMap tiles, zero API key / zero CDN JS)

const TILE_SIZE = 256;
const SUBDOMAINS = ['a', 'b', 'c'];

function clampLat(lat) {
  return Math.max(-85.05112878, Math.min(85.05112878, Number(lat) || 0));
}

function latLngToWorld(lat, lng, zoom) {
  const scale = TILE_SIZE * (2 ** zoom);
  const x = ((Number(lng) + 180) / 360) * scale;
  const sinLat = Math.sin((clampLat(lat) * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldToLatLng(x, y, zoom) {
  const scale = TILE_SIZE * (2 ** zoom);
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
}

function tileUrl(z, x, y) {
  const count = 2 ** z;
  const wx = ((x % count) + count) % count;
  if (y < 0 || y >= count) return '';
  return `https://tile.openstreetmap.org/${z}/${wx}/${y}.png`;
}

function fallbackTileUrl(z, x, y, tier = 1) {
  const count = 2 ** z;
  const wx = ((x % count) + count) % count;
  if (y < 0 || y >= count) return '';
  const s = SUBDOMAINS[(wx + y) % SUBDOMAINS.length];
  if (tier === 1) return `https://${s}.basemaps.cartocdn.com/rastertiles/voyager/${z}/${wx}/${y}.png`;
  return `https://${s}.tile.openstreetmap.fr/hot/${z}/${wx}/${y}.png`;
}

export function mountRealMap(container, initialOpts = {}) {
  let state = {
    hubLat: initialOpts.hubLat ?? 12.9716,
    hubLng: initialOpts.hubLng ?? 77.5946,
    hubLabel: initialOpts.hubLabel || 'Fulfillment Hub',
    destLat: initialOpts.destLat ?? 12.99,
    destLng: initialOpts.destLng ?? 77.61,
    destLabel: initialOpts.destLabel || 'Customer',
    custGpsShared: Boolean(initialOpts.custGpsShared),
    dpLat: initialOpts.dpLat ?? 12.98,
    dpLng: initialOpts.dpLng ?? 77.6,
    dpLabel: initialOpts.dpLabel || 'Delivery Partner',
    showHub: initialOpts.showHub !== false,
    routePoints: Array.isArray(initialOpts.routePoints) ? initialOpts.routePoints : null,
    pickMode: false,
    onPick: initialOpts.onPick || null,
  };

  container.innerHTML = `
    <div class="real-map-root" tabindex="0">
      <div class="rmap-tiles"></div>
      <svg class="rmap-svg" width="100%" height="100%"></svg>
      <div class="rmap-markers"></div>
      <div class="rmap-pick-banner" hidden>📌 Tap anywhere on the street map to set exact Delivery Pin</div>
      <div class="rmap-controls">
        <button type="button" class="rmap-btn" data-rmap-zoom="1" title="Zoom in">＋</button>
        <button type="button" class="rmap-btn" data-rmap-zoom="-1" title="Zoom out">－</button>
        <button type="button" class="rmap-btn" data-rmap-fit title="Fit Rider & Customer">⌖</button>
      </div>
      <div class="rmap-attrib">© OpenStreetMap contributors</div>
    </div>
  `;

  const root = container.querySelector('.real-map-root');
  const tilesEl = container.querySelector('.rmap-tiles');
  const svgEl = container.querySelector('.rmap-svg');
  const markersEl = container.querySelector('.rmap-markers');
  const pickBanner = container.querySelector('.rmap-pick-banner');
  const tileCache = new Map();

  let zoom = 13;
  let centerLat = (state.dpLat + state.destLat) / 2;
  let centerLng = (state.dpLng + state.destLng) / 2;
  let dragging = false;
  let movedDist = 0;
  let dragStart = null;
  const activePointers = new Map();
  let pinchStartDist = 0;
  let pinchStartZoom = zoom;
  let didInitialFit = false;

  function fitBounds(includeHub = state.showHub) {
    const pts = [
      [state.dpLat, state.dpLng],
      [state.destLat, state.destLng],
      ...(includeHub && Number.isFinite(state.hubLat) && Number.isFinite(state.hubLng) ? [[state.hubLat, state.hubLng]] : []),
    ].filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
    if (!pts.length) return;
    const minLat = Math.min(...pts.map(p => p[0]));
    const maxLat = Math.max(...pts.map(p => p[0]));
    const minLng = Math.min(...pts.map(p => p[1]));
    const maxLng = Math.max(...pts.map(p => p[1]));
    centerLat = (minLat + maxLat) / 2;
    centerLng = (minLng + maxLng) / 2;

    const w = root.clientWidth || 560;
    const h = root.clientHeight || 280;
    let bestZ = 15;
    for (let z = 16; z >= 5; z--) {
      const p1 = latLngToWorld(maxLat, minLng, z);
      const p2 = latLngToWorld(minLat, maxLng, z);
      if (Math.abs(p2.x - p1.x) < w * 0.72 && Math.abs(p2.y - p1.y) < h * 0.68) {
        bestZ = z;
        break;
      }
      bestZ = z;
    }
    zoom = Math.max(5, Math.min(17, bestZ));
    render();
  }

  function toScreen(lat, lng) {
    const w = root.clientWidth || 560;
    const h = root.clientHeight || 280;
    const cw = latLngToWorld(centerLat, centerLng, zoom);
    const pw = latLngToWorld(lat, lng, zoom);
    return { x: w / 2 + (pw.x - cw.x), y: h / 2 + (pw.y - cw.y) };
  }

  function renderTiles() {
    const w = root.clientWidth || 560;
    const h = root.clientHeight || 280;
    const cw = latLngToWorld(centerLat, centerLng, zoom);
    const topLeftX = cw.x - w / 2;
    const topLeftY = cw.y - h / 2;
    const startTx = Math.floor(topLeftX / TILE_SIZE);
    const endTx = Math.floor((topLeftX + w) / TILE_SIZE);
    const startTy = Math.floor(topLeftY / TILE_SIZE);
    const endTy = Math.floor((topLeftY + h) / TILE_SIZE);
    const needed = new Set();

    for (let ty = startTy; ty <= endTy; ty++) {
      for (let tx = startTx; tx <= endTx; tx++) {
        const key = `${zoom}/${tx}/${ty}`;
        needed.add(key);
        const left = Math.round(tx * TILE_SIZE - topLeftX);
        const top = Math.round(ty * TILE_SIZE - topLeftY);
        let img = tileCache.get(key);
        if (!img) {
          const url = tileUrl(zoom, tx, ty);
          if (!url) continue;
          img = document.createElement('img');
          img.className = 'rmap-tile';
          img.draggable = false;
          img.alt = '';
          img.src = url;
          img.dataset.fallback = '0';
          img.addEventListener('error', () => {
            const tier = Number(img.dataset.fallback || '0');
            if (tier < 2) {
              img.dataset.fallback = String(tier + 1);
              img.src = fallbackTileUrl(zoom, tx, ty, tier + 1);
            }
          });
          tileCache.set(key, img);
          tilesEl.appendChild(img);
        }
        img.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      }
    }
    for (const [key, img] of tileCache) {
      if (!needed.has(key)) {
        img.remove();
        tileCache.delete(key);
      }
    }
  }

  function renderOverlay() {
    const w = root.clientWidth || 560;
    const h = root.clientHeight || 280;
    svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const showHubPin = Boolean(state.showHub && Number.isFinite(state.hubLat) && Number.isFinite(state.hubLng));
    const hubPt = showHubPin ? toScreen(state.hubLat, state.hubLng) : null;
    const dpPt = toScreen(state.dpLat, state.dpLng);
    const destPt = toScreen(state.destLat, state.destLng);

    const routeCoords = (state.routePoints && state.routePoints.length >= 2)
      ? state.routePoints.map(([la, ln]) => toScreen(la, ln))
      : [dpPt, destPt];
    const polyStr = routeCoords.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

    svgEl.innerHTML = `
      ${showHubPin ? `<line x1="${hubPt.x.toFixed(1)}" y1="${hubPt.y.toFixed(1)}" x2="${dpPt.x.toFixed(1)}" y2="${dpPt.y.toFixed(1)}"
        stroke="#64748b" stroke-width="3" stroke-dasharray="6 6" opacity="0.65"/>` : ''}
      <polyline points="${polyStr}" fill="none" stroke="#1d4ed8" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.28"/>
      <polyline points="${polyStr}" fill="none" stroke="#2563eb" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="9 6"/>
    `;

    markersEl.innerHTML = `
      ${showHubPin ? `<div class="rmap-pin rmap-pin-hub" style="transform:translate(${hubPt.x.toFixed(1)}px,${hubPt.y.toFixed(1)}px)">
        <span class="rmap-pin-badge">🏢</span>
        <span class="rmap-pin-tag">${state.hubLabel || 'Hub'}</span>
      </div>` : ''}
      <div class="rmap-pin rmap-pin-cust ${state.custGpsShared ? 'live-shared' : ''}" style="transform:translate(${destPt.x.toFixed(1)}px,${destPt.y.toFixed(1)}px)">
        <span class="rmap-pin-badge">🏠</span>
        <span class="rmap-pin-tag">${state.custGpsShared ? 'Customer Live GPS ✓' : 'Customer (PIN)'}</span>
      </div>
      <div class="rmap-pin rmap-pin-rider" style="transform:translate(${dpPt.x.toFixed(1)}px,${dpPt.y.toFixed(1)}px)">
        <span class="rmap-pulse"></span>
        <span class="rmap-pin-badge">🛵</span>
        <span class="rmap-pin-tag">Delivery Boy</span>
      </div>
    `;
  }

  function render() {
    if (pickBanner) pickBanner.hidden = !state.pickMode;
    root.classList.toggle('pick-active', Boolean(state.pickMode));
    renderTiles();
    renderOverlay();
  }

  root.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.rmap-controls')) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    root.setPointerCapture?.(e.pointerId);
    if (activePointers.size === 2) {
      dragging = false;
      const pts = [...activePointers.values()];
      pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoom = zoom;
      return;
    }
    dragging = true;
    movedDist = 0;
    const cw = latLngToWorld(centerLat, centerLng, zoom);
    dragStart = { clientX: e.clientX, clientY: e.clientY, worldX: cw.x, worldY: cw.y };
  });

  root.addEventListener('pointermove', (e) => {
    if (activePointers.has(e.pointerId)) {
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (activePointers.size === 2 && pinchStartDist > 0) {
      const pts = [...activePointers.values()];
      const curDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const scaleRatio = curDist / pinchStartDist;
      const deltaZ = Math.round(Math.log2(Math.max(0.25, scaleRatio)));
      const nextZ = Math.max(4, Math.min(18, pinchStartZoom + deltaZ));
      if (nextZ !== zoom) { zoom = nextZ; render(); }
      return;
    }
    if (!dragging || !dragStart) return;
    const dx = e.clientX - dragStart.clientX;
    const dy = e.clientY - dragStart.clientY;
    movedDist = Math.hypot(dx, dy);
    const nextCenter = worldToLatLng(dragStart.worldX - dx, dragStart.worldY - dy, zoom);
    centerLat = clampLat(nextCenter.lat);
    centerLng = nextCenter.lng;
    render();
  });

  const endPointer = (e) => {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinchStartDist = 0;
    if (!dragging) return;
    dragging = false;
    if (movedDist < 8 && state.pickMode && typeof state.onPick === 'function') {
      const rect = root.getBoundingClientRect();
      const cw = latLngToWorld(centerLat, centerLng, zoom);
      const clickWorldX = cw.x - rect.width / 2 + (e.clientX - rect.left);
      const clickWorldY = cw.y - rect.height / 2 + (e.clientY - rect.top);
      const picked = worldToLatLng(clickWorldX, clickWorldY, zoom);
      state.destLat = picked.lat;
      state.destLng = picked.lng;
      state.custGpsShared = true;
      state.pickMode = false;
      render();
      state.onPick(picked.lat, picked.lng);
    }
  };
  root.addEventListener('pointerup', endPointer);
  root.addEventListener('pointercancel', endPointer);

  root.addEventListener('wheel', (e) => {
    e.preventDefault();
    const nextZ = Math.max(4, Math.min(18, zoom + (e.deltaY < 0 ? 1 : -1)));
    if (nextZ !== zoom) { zoom = nextZ; render(); }
  }, { passive: false });

  root.querySelectorAll('[data-rmap-zoom]').forEach(btn => btn.addEventListener('click', () => {
    zoom = Math.max(4, Math.min(18, zoom + Number(btn.dataset.rmapZoom)));
    render();
  }));
  root.querySelector('[data-rmap-fit]')?.addEventListener('click', () => fitBounds(true));

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (!didInitialFit && root.clientWidth > 0 && root.clientHeight > 0) {
      didInitialFit = true;
      fitBounds(false);
    } else {
      render();
    }
  }) : null;
  ro?.observe(root);
  setTimeout(() => { if (!didInitialFit) { didInitialFit = true; fitBounds(false); } }, 120);

  return {
    update(nextState = {}) {
      const prevDp = `${state.dpLat},${state.dpLng}`;
      const prevDest = `${state.destLat},${state.destLng}`;
      state = { ...state, ...nextState };
      render();
      if (`${state.dpLat},${state.dpLng}` !== prevDp || `${state.destLat},${state.destLng}` !== prevDest) {
        // Keep current user viewport unless they hit Fit; markers slide smoothly!
      }
    },
    setPickMode(enabled) {
      state.pickMode = Boolean(enabled);
      render();
    },
    focusPoint(lat, lng, targetZoom = 15) {
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      centerLat = clampLat(lat);
      centerLng = lng;
      zoom = Math.max(zoom, targetZoom);
      render();
    },
    focusOrder(orderId) {
      const ord = state.activeOrders.find(o => o.id === Number(orderId));
      if (!ord) return;
      state.selectedOrderId = ord.id;
      const pts = [];
      if (validPt(ord.dest_lat, ord.dest_lng)) pts.push([Number(ord.dest_lat), Number(ord.dest_lng)]);
      if (validPt(ord.dp_lat, ord.dp_lng)) pts.push([Number(ord.dp_lat), Number(ord.dp_lng)]);
      if (validPt(ord.hub_lat, ord.hub_lng)) pts.push([Number(ord.hub_lat), Number(ord.hub_lng)]);
      if (!pts.length) return;
      const minLat = Math.min(...pts.map(p => p[0])), maxLat = Math.max(...pts.map(p => p[0]));
      const minLng = Math.min(...pts.map(p => p[1])), maxLng = Math.max(...pts.map(p => p[1]));
      centerLat = (minLat + maxLat) / 2;
      centerLng = (minLng + maxLng) / 2;
      zoom = pts.length === 1 ? 15 : 13;
      render();
    },
    fitBounds,
    destroy() {
      ro?.disconnect();
      tileCache.clear();
      container.innerHTML = '';
    },
  };
}

export function mountFleetMap(container, initialOpts = {}) {
  let state = {
    hubs: Array.isArray(initialOpts.hubs) ? initialOpts.hubs : [],
    riders: Array.isArray(initialOpts.riders) ? initialOpts.riders : [],
    activeOrders: Array.isArray(initialOpts.activeOrders) ? initialOpts.activeOrders : [],
    selectedOrderId: initialOpts.selectedOrderId || null,
    onSelectOrder: initialOpts.onSelectOrder || null,
  };

  container.innerHTML = `
    <div class="real-map-root" style="height:430px" tabindex="0">
      <div class="rmap-tiles"></div>
      <svg class="rmap-svg" width="100%" height="100%"></svg>
      <div class="rmap-markers"></div>
      <div class="rmap-controls">
        <button type="button" class="rmap-btn" data-rmap-zoom="1" title="Zoom in">＋</button>
        <button type="button" class="rmap-btn" data-rmap-zoom="-1" title="Zoom out">－</button>
        <button type="button" class="rmap-btn" data-rmap-fit title="Fit All Hubs & Riders">⌖</button>
      </div>
      <div class="rmap-attrib">© OpenStreetMap contributors</div>
    </div>
  `;

  const root = container.querySelector('.real-map-root');
  const tilesEl = container.querySelector('.rmap-tiles');
  const svgEl = container.querySelector('.rmap-svg');
  const markersEl = container.querySelector('.rmap-markers');
  const tileCache = new Map();

  let zoom = 12;
  let centerLat = 23.1815;
  let centerLng = 79.9864;
  let dragging = false;
  let dragStart = null;
  const activePointers = new Map();
  let pinchStartDist = 0;
  let pinchStartZoom = zoom;
  let didInitialFit = false;

  const validPt = (la, ln) => la !== null && la !== undefined && ln !== null && ln !== undefined
    && Number.isFinite(Number(la)) && Number.isFinite(Number(ln)) && !(Number(la) === 0 && Number(ln) === 0);

  function collectPts() {
    const pts = [];
    for (const h of state.hubs) {
      if (validPt(h.lat, h.lng)) pts.push([Number(h.lat), Number(h.lng)]);
    }
    for (const r of state.riders) {
      if (validPt(r.lat, r.lng)) pts.push([Number(r.lat), Number(r.lng)]);
    }
    for (const o of state.activeOrders) {
      if (validPt(o.dest_lat, o.dest_lng)) pts.push([Number(o.dest_lat), Number(o.dest_lng)]);
    }
    return pts;
  }

  function fitBounds() {
    const pts = collectPts();
    if (!pts.length) return render();
    const minLat = Math.min(...pts.map(p => p[0]));
    const maxLat = Math.max(...pts.map(p => p[0]));
    const minLng = Math.min(...pts.map(p => p[1]));
    const maxLng = Math.max(...pts.map(p => p[1]));
    centerLat = (minLat + maxLat) / 2;
    centerLng = (minLng + maxLng) / 2;
    const w = root.clientWidth || 720;
    const h = root.clientHeight || 430;
    let bestZ = 14;
    for (let z = 15; z >= 5; z--) {
      const p1 = latLngToWorld(maxLat, minLng, z);
      const p2 = latLngToWorld(minLat, maxLng, z);
      if (Math.abs(p2.x - p1.x) < w * 0.76 && Math.abs(p2.y - p1.y) < h * 0.72) {
        bestZ = z;
        break;
      }
      bestZ = z;
    }
    zoom = Math.max(5, Math.min(16, bestZ));
    render();
  }

  function toScreen(lat, lng) {
    const w = root.clientWidth || 720;
    const h = root.clientHeight || 430;
    const cw = latLngToWorld(centerLat, centerLng, zoom);
    const pw = latLngToWorld(lat, lng, zoom);
    return { x: w / 2 + (pw.x - cw.x), y: h / 2 + (pw.y - cw.y) };
  }

  function renderTiles() {
    const w = root.clientWidth || 720;
    const h = root.clientHeight || 430;
    const cw = latLngToWorld(centerLat, centerLng, zoom);
    const topLeftX = cw.x - w / 2;
    const topLeftY = cw.y - h / 2;
    const startTx = Math.floor(topLeftX / TILE_SIZE);
    const endTx = Math.floor((topLeftX + w) / TILE_SIZE);
    const startTy = Math.floor(topLeftY / TILE_SIZE);
    const endTy = Math.floor((topLeftY + h) / TILE_SIZE);
    const needed = new Set();

    for (let ty = startTy; ty <= endTy; ty++) {
      for (let tx = startTx; tx <= endTx; tx++) {
        const key = `${zoom}/${tx}/${ty}`;
        needed.add(key);
        const left = Math.round(tx * TILE_SIZE - topLeftX);
        const top = Math.round(ty * TILE_SIZE - topLeftY);
        let img = tileCache.get(key);
        if (!img) {
          const url = tileUrl(zoom, tx, ty);
          if (!url) continue;
          img = document.createElement('img');
          img.className = 'rmap-tile';
          img.draggable = false;
          img.alt = '';
          img.src = url;
          img.dataset.fallback = '0';
          img.addEventListener('error', () => {
            const tier = Number(img.dataset.fallback || '0');
            if (tier < 2) {
              img.dataset.fallback = String(tier + 1);
              img.src = fallbackTileUrl(zoom, tx, ty, tier + 1);
            }
          });
          tileCache.set(key, img);
          tilesEl.appendChild(img);
        }
        img.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      }
    }
    for (const [key, img] of tileCache) {
      if (!needed.has(key)) {
        img.remove();
        tileCache.delete(key);
      }
    }
  }

  function render() {
    renderTiles();
    const w = root.clientWidth || 720;
    const h = root.clientHeight || 430;
    svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);

    const lines = [];
    for (const o of state.activeOrders) {
      if (Number.isFinite(Number(o.dp_lat)) && Number.isFinite(Number(o.dp_lng)) && Number.isFinite(Number(o.dest_lat)) && Number.isFinite(Number(o.dest_lng))) {
        const p1 = toScreen(Number(o.dp_lat), Number(o.dp_lng));
        const p2 = toScreen(Number(o.dest_lat), Number(o.dest_lng));
        lines.push(`<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" stroke="#2563eb" stroke-width="2.5" stroke-dasharray="6 5" opacity="0.65"/>`);
      }
    }
    svgEl.innerHTML = lines.join('');

    const escTxt = (s = '') => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const hubHtml = state.hubs.filter(x => validPt(x.lat, x.lng)).map(x => {
      const pt = toScreen(Number(x.lat), Number(x.lng));
      return `<div class="rmap-pin rmap-pin-hub" style="transform:translate(${pt.x.toFixed(1)}px,${pt.y.toFixed(1)}px)">
        <span class="rmap-pin-badge">🏢</span>
        <span class="rmap-pin-tag">${escTxt(x.name)}</span>
      </div>`;
    }).join('');
    const custHtml = state.activeOrders.filter(o => validPt(o.dest_lat, o.dest_lng)).map(o => {
      const pt = toScreen(Number(o.dest_lat), Number(o.dest_lng));
      const sel = state.selectedOrderId === o.id;
      return `<div class="rmap-pin rmap-pin-cust ${o.cust_gps_shared ? 'live-shared' : ''}" data-fleet-ord="${o.id}" style="pointer-events:auto;cursor:pointer;transform:translate(${pt.x.toFixed(1)}px,${pt.y.toFixed(1)}px);${sel ? 'z-index:9' : ''}">
        <span class="rmap-pin-badge" style="width:${sel ? 34 : 28}px;height:${sel ? 34 : 28}px;font-size:${sel ? 16 : 13}px">🏠</span>
        <span class="rmap-pin-tag">#${o.id} · ${escTxt((o.customer_name || 'Customer').split(' ')[0])}</span>
      </div>`;
    }).join('');
    const riderHtml = state.riders.filter(r => validPt(r.lat, r.lng)).map(r => {
      const pt = toScreen(Number(r.lat), Number(r.lng));
      const firstOrdId = r.activeOrderIds?.[0] || '';
      return `<div class="rmap-pin rmap-pin-rider" ${firstOrdId ? `data-fleet-ord="${firstOrdId}"` : ''} style="pointer-events:auto;cursor:pointer;transform:translate(${pt.x.toFixed(1)}px,${pt.y.toFixed(1)}px)">
        <span class="rmap-pulse"></span>
        <span class="rmap-pin-badge">🛵</span>
        <span class="rmap-pin-tag">${escTxt(r.name)}${firstOrdId ? ` (#${firstOrdId})` : ''}</span>
      </div>`;
    }).join('');

    markersEl.innerHTML = `${hubHtml}${custHtml}${riderHtml}`;
    markersEl.querySelectorAll('[data-fleet-ord]').forEach(el => el.addEventListener('click', (e) => {
      e.stopPropagation();
      const oid = Number(el.dataset.fleetOrd);
      state.selectedOrderId = oid;
      if (typeof state.onSelectOrder === 'function') state.onSelectOrder(oid);
      render();
    }));
  }

  root.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.rmap-controls')) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    root.setPointerCapture?.(e.pointerId);
    if (activePointers.size === 2) {
      dragging = false;
      const pts = [...activePointers.values()];
      pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchStartZoom = zoom;
      return;
    }
    dragging = true;
    const cw = latLngToWorld(centerLat, centerLng, zoom);
    dragStart = { clientX: e.clientX, clientY: e.clientY, worldX: cw.x, worldY: cw.y };
  });
  root.addEventListener('pointermove', (e) => {
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size === 2 && pinchStartDist > 0) {
      const pts = [...activePointers.values()];
      const curDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const nextZ = Math.max(4, Math.min(18, pinchStartZoom + Math.round(Math.log2(Math.max(0.25, curDist / pinchStartDist)))));
      if (nextZ !== zoom) { zoom = nextZ; render(); }
      return;
    }
    if (!dragging || !dragStart) return;
    const dx = e.clientX - dragStart.clientX;
    const dy = e.clientY - dragStart.clientY;
    const nextCenter = worldToLatLng(dragStart.worldX - dx, dragStart.worldY - dy, zoom);
    centerLat = clampLat(nextCenter.lat);
    centerLng = nextCenter.lng;
    render();
  });
  const endPtr = (e) => { activePointers.delete(e.pointerId); if (activePointers.size < 2) pinchStartDist = 0; dragging = false; };
  root.addEventListener('pointerup', endPtr);
  root.addEventListener('pointercancel', endPtr);
  root.addEventListener('wheel', (e) => {
    e.preventDefault();
    const nextZ = Math.max(4, Math.min(18, zoom + (e.deltaY < 0 ? 1 : -1)));
    if (nextZ !== zoom) { zoom = nextZ; render(); }
  }, { passive: false });
  root.querySelectorAll('[data-rmap-zoom]').forEach(btn => btn.addEventListener('click', () => {
    zoom = Math.max(4, Math.min(18, zoom + Number(btn.dataset.rmapZoom)));
    render();
  }));
  root.querySelector('[data-rmap-fit]')?.addEventListener('click', () => fitBounds());

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (!didInitialFit && root.clientWidth > 0 && root.clientHeight > 0) {
      didInitialFit = true;
      fitBounds();
    } else render();
  }) : null;
  ro?.observe(root);
  setTimeout(() => { if (!didInitialFit) { didInitialFit = true; fitBounds(); } }, 120);

  return {
    update(next = {}) {
      state = { ...state, ...next };
      render();
    },
    focusPoint(lat, lng, targetZoom = 15) {
      if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return;
      centerLat = clampLat(Number(lat));
      centerLng = Number(lng);
      zoom = Math.max(zoom, targetZoom);
      render();
    },
    focusOrder(orderId) {
      const ord = state.activeOrders.find(o => o.id === Number(orderId));
      if (!ord) return;
      state.selectedOrderId = ord.id;
      const pts = [];
      if (validPt(ord.dest_lat, ord.dest_lng)) pts.push([Number(ord.dest_lat), Number(ord.dest_lng)]);
      if (validPt(ord.dp_lat, ord.dp_lng)) pts.push([Number(ord.dp_lat), Number(ord.dp_lng)]);
      if (validPt(ord.hub_lat, ord.hub_lng)) pts.push([Number(ord.hub_lat), Number(ord.hub_lng)]);
      if (!pts.length) return;
      const minLat = Math.min(...pts.map(p => p[0])), maxLat = Math.max(...pts.map(p => p[0]));
      const minLng = Math.min(...pts.map(p => p[1])), maxLng = Math.max(...pts.map(p => p[1]));
      centerLat = (minLat + maxLat) / 2;
      centerLng = (minLng + maxLng) / 2;
      zoom = pts.length === 1 ? 15 : 13;
      render();
    },
    fitBounds,
    destroy() { ro?.disconnect(); tileCache.clear(); container.innerHTML = ''; },
  };
}
