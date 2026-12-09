(() => {
'use strict';

const cfg = window.APP_CONFIG || {};
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = (n) => '₹' + n;
const fmtTime = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const fmtDate = (ms) => new Date(ms).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const initials = (name) => name.split(' ').map((w) => w[0] || '').join('').slice(0, 2).toUpperCase();
const empty = (msg) => `<div class="empty">${esc(msg)}</div>`;
// Ignore repeat taps while an action is still running (prevents double bookings and double charges)
const once = (fn) => { let busy = false; return async (...a) => { if (busy) return; busy = true; try { return await fn(...a); } finally { busy = false; } }; };

const state = {
  token: localStorage.getItem('lpu_token'),
  user: null,
  stops: [],
  meta: null,      // { segMin, seats, fare }
  carts: [],
  trips: [],
  from: 0,
  ridesTab: 'bookings',
  selectedTrip: null,
  view: 'home',
  map: null,
  markers: {},
  routeLegs: [],
  routeLines: [],
  youMarker: null,
  you: null,
  pollTimer: null,
};

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (state.token) headers.Authorization = 'Bearer ' + state.token;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.token && !path.startsWith('/api/auth/')) {
    signOut();
    throw new Error('Please sign in again');
  }
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), 2600);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load the payment gateway'));
    document.head.appendChild(s);
  });
}

// ---------- Auth ----------
function showAuth() {
  $('#auth').classList.remove('hidden');
  $('#shell').classList.add('hidden');
  clearInterval(state.pollTimer);
}

function setAuthMode(mode) {
  const registering = mode === 'register';
  $('#loginForm').classList.toggle('hidden', registering);
  $('#registerForm').classList.toggle('hidden', !registering);
  $('#loginTab').classList.toggle('on', !registering);
  $('#registerTab').classList.toggle('on', registering);
}

function signOut() {
  state.token = null;
  state.user = null;
  localStorage.removeItem('lpu_token');
  ['#loginUsername', '#loginPassword', '#registerName', '#registerUsername', '#registerPassword'].forEach((id) => { $(id).value = ''; });
  setAuthMode('login');
  state.carts = []; state.trips = []; state.selectedTrip = null;
  resetRide();
  showAuth();
}

async function login() {
  const username = $('#loginUsername').value.trim();
  const password = $('#loginPassword').value;
  if (!username || !password) return toast('Enter your username and password');
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: { username, password } });
    state.token = r.token;
    localStorage.setItem('lpu_token', r.token);
    await boot();
  } catch (e) { toast(e.message); }
}

async function register() {
  const name = $('#registerName').value.trim();
  const username = $('#registerUsername').value.trim();
  const password = $('#registerPassword').value;
  if (!name || !username || !password) return toast('Complete all fields');
  try {
    const r = await api('/api/auth/register', { method: 'POST', body: { name, username, password } });
    state.token = r.token;
    localStorage.setItem('lpu_token', r.token);
    await boot();
  } catch (e) { toast(e.message); }
}

// ---------- Boot ----------
async function boot() {
  if (!state.token) return showAuth();
  try {
    state.user = (await api('/api/me')).user;
    state.meta = await api('/api/meta');
    state.stops = state.meta.stops;
    renderDemo();
    $('#auth').classList.add('hidden');
    $('#shell').classList.remove('hidden');
    buildStopUI();
    renderUser();
    updateBalance();
    setupWallet();
    startGps();
    initMap().catch((e) => { console.warn(e); showMapFallback(); toast(e.message); });
    startPolling();
    go('home');
  } catch (e) {
    showAuth();
    if (!/sign in/i.test(e.message)) toast(e.message);
  }
}

// ---------- Stops and selects ----------
function buildStopUI() {
  const opts = state.stops.map((s) => `<option value="${s.id}">${esc(s.block)} · ${esc(s.name)}</option>`).join('');
  ['#homeFrom', '#bookFrom', '#bookTo', '#lostStop'].forEach((id) => { $(id).innerHTML = opts; });
  $('#homeSearch').value = ''; $('#bookSearch').value = '';
  $('#homeFrom').value = String(state.from);
  $('#stopList').innerHTML = state.stops.map((s) => `
    <button class="row-item" data-stop="${s.id}">
      <span class="block">${esc(s.block)}</span>
      <span class="grow"><b>${esc(s.name)}</b></span>
      <span class="muted small">Set</span>
    </button>`).join('');
}

function filterStopSelects(query, ids) {
  const q = query.trim().toLowerCase();
  ids.forEach(id => {
    const select = $(id), previous = select.value;
    const matches = state.stops.filter(s => !q || `${s.block} ${s.name}`.toLowerCase().includes(q));
    select.innerHTML = matches.map(s => `<option value="${s.id}">${esc(s.block)} · ${esc(s.name)}</option>`).join('');
    if (matches.some(s => String(s.id) === previous)) select.value = previous;
  });
}
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('lpu_theme', theme);
  $('#themeToggle').textContent = theme === 'dark' ? '☀︎' : '☾';
  $('#themeToggle').setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`);
  refreshMapTiles();
}

function setFrom(id) {
  state.from = Number(id);
  $('#homeFrom').value = String(state.from);
  updateCartMarkers();
  renderHome();
  toast(`Showing carts for ${state.stops[state.from].name}`);
}

const etaTo = (cart, stop) => Math.ceil((((stop - cart.p) % state.stops.length) + state.stops.length) % state.stops.length * state.meta.segMin);

// ---------- Map: Leaflet + OpenStreetMap tiles (no Google key required) ----------
function mapTileUrl() {
  // Use standard OpenStreetMap tiles: no CARTO key or Google key is required.
  return 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
}
function refreshMapTiles() {
  if (!state.map) return;
  if (state.tileLayer) state.map.removeLayer(state.tileLayer);
  state.tileLayer = L.tileLayer(mapTileUrl(), {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(state.map);
  const pane = state.map.getPane('tilePane');
  if (pane) pane.classList.toggle('map-tiles-dark', document.documentElement.dataset.theme !== 'light');
}
function showMapFallback() {
  $('#map').classList.add('hidden');
  $('#mapFallback').classList.remove('hidden');
}
function interpolateLine(coords, fraction) {
  if (!coords || coords.length < 2) return null;
  const lengths = [];
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = Math.hypot(coords[i][0] - coords[i-1][0], coords[i][1] - coords[i-1][1]);
    lengths.push(d); total += d;
  }
  let target = Math.max(0, Math.min(1, fraction)) * total;
  for (let i = 0; i < lengths.length; i++) {
    if (target <= lengths[i] || i === lengths.length - 1) {
      const f = lengths[i] ? target / lengths[i] : 0;
      const a = coords[i], b = coords[i+1];
      const lat = a[0] + (b[0] - a[0]) * f;
      const lng = a[1] + (b[1] - a[1]) * f;
      const bearing = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
      return { lat, lng, bearing };
    }
    target -= lengths[i];
  }
  return { lat: coords.at(-1)[0], lng: coords.at(-1)[1], bearing: 0 };
}
async function loadCampusRoadRoutes() {
  // Ask OSRM for road-following geometry between each configured campus stop.
  // If a campus path is not routable, that leg falls back to its stop-to-stop line.
  const stops = state.stops;
  const legs = await Promise.all(stops.map(async (a, i) => {
    const b = stops[(i + 1) % stops.length];
    const url = `https://router.project-osrm.org/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson&steps=false`;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('Routing unavailable');
      const data = await res.json();
      const raw = data.routes?.[0]?.geometry?.coordinates;
      if (!raw?.length) throw new Error('No road route');
      return raw.map(([lng, lat]) => [lat, lng]);
    } catch (_) { return [[a.lat, a.lng], [b.lat, b.lng]]; }
  }));
  state.routeLegs = legs;
  state.routeLines.forEach(line => state.map?.removeLayer(line));
  state.routeLines = legs.map(coords => L.polyline(coords, {
    color: '#ff8a24', weight: 5, opacity: .92, lineCap: 'round', lineJoin: 'round'
  }).addTo(state.map));
  updateCartMarkers();
}
async function initMap() {
  if (state.map || !window.L) return showMapFallback();
  const stops = state.stops;
  const points = stops.map(s => [s.lat, s.lng]);
  state.map = L.map('map', { zoomControl: false, scrollWheelZoom: true }).setView(points[0], 16);
  refreshMapTiles();
  L.control.zoom({ position: 'bottomright' }).addTo(state.map);
  // Initial line appears immediately; replaced with road-following geometry when routing loads.
  const previewLine = L.polyline([...points, points[0]], { color: '#ff8a24', weight: 4, opacity: .55, dashArray: '7 8' }).addTo(state.map);
  state.routeLines.push(previewLine);
  stops.forEach(s => {
    const icon = L.divIcon({ className: 'stop-pin-wrap', html: `<span class="stop-pin">${esc(s.block)}</span>`, iconSize: [38, 38], iconAnchor: [19, 19] });
    L.marker([s.lat, s.lng], { icon }).addTo(state.map).bindPopup(`<b>${esc(s.block)} · ${esc(s.name)}</b>`);
  });
  state.map.fitBounds(points, { padding: [28, 28] });
  updateCartMarkers(); updateYou();
  setTimeout(() => state.map.invalidateSize(), 120);
  loadCampusRoadRoutes().catch(err => console.warn('Campus road routing:', err));
}
function cartIcon(bearing = 0) {
  const svg = `<span class="cart-vehicle-rotor" style="transform:rotate(${bearing}deg)"><svg viewBox="0 0 48 48" aria-hidden="true"><path d="M8 29h32l-3-12a4 4 0 0 0-4-3H17a4 4 0 0 0-4 3L8 29Z" fill="#ff8a24" stroke="#fff" stroke-width="2.5"/><path d="M16 17h16l2 9H13l3-9Z" fill="#20242b"/><path d="M6 29h36v7H6z" fill="#ff8a24" stroke="#fff" stroke-width="2"/><circle cx="15" cy="37" r="4" fill="#171717" stroke="#fff" stroke-width="1.5"/><circle cx="33" cy="37" r="4" fill="#171717" stroke="#fff" stroke-width="1.5"/></svg></span>`;
  return L.divIcon({ className: 'cart-pin-wrap', html: `<span class="cart-vehicle">${svg}</span>`, iconSize: [48, 48], iconAnchor: [24, 24] });
}
function updateCartMarkers() {
  if (!state.map) return;
  state.carts.forEach(c => {
    const index = Math.floor(c.p) % state.stops.length;
    const fraction = c.p - Math.floor(c.p);
    const roadPoint = c.source === 'driver GPS' ? null : (state.routeLegs[index] ? interpolateLine(state.routeLegs[index], fraction) : null);
    const pos = roadPoint ? [roadPoint.lat, roadPoint.lng] : [c.lat, c.lng];
    const bearing = roadPoint?.bearing || 0;
    if (!state.markers[c.id]) state.markers[c.id] = L.marker(pos, { icon: cartIcon(bearing), zIndexOffset: 900 }).addTo(state.map);
    else {
      state.markers[c.id].setLatLng(pos);
      state.markers[c.id].setIcon(cartIcon(bearing));
    }
    state.markers[c.id].bindTooltip(`${c.name} · ${etaTo(c, state.from)} min to ${state.stops[state.from]?.name || 'your stop'}`);
  });
}

// ---------- Live GPS of the passenger ----------
let gpsWatching = false;
function startGps() {
  if (gpsWatching || !navigator.geolocation) return;
  gpsWatching = true;
  navigator.geolocation.watchPosition(
    p => { state.you = { lat: p.coords.latitude, lng: p.coords.longitude }; updateYou(); },
    () => {}, { enableHighAccuracy: true, maximumAge: 5000 }
  );
}
function updateYou() {
  if (!state.map || !state.you) return;
  const pos = [state.you.lat, state.you.lng];
  const icon = L.divIcon({ className: 'you-pin-wrap', html: '<span class="you-pin"></span>', iconSize: [22, 22], iconAnchor: [11, 11] });
  if (!state.youMarker) state.youMarker = L.marker(pos, { icon, zIndexOffset: 1000 }).addTo(state.map).bindTooltip('You are here');
  else state.youMarker.setLatLng(pos);
}

// ---------- Live carts ----------
async function refreshCarts() {
  const { carts } = await api('/api/carts');
  state.carts = carts;
  updateCartMarkers();
  renderHome();
  if (state.view === 'timetable') renderTimetable();
  if (state.view === 'book') loadTrips().catch(() => {});
}

function startPolling() {
  clearInterval(state.pollTimer);
  refreshCarts().catch(() => {});
  state.pollTimer = setInterval(() => refreshCarts().catch(() => {}), 2000);
}

function renderHome() {
  if (!state.carts.length) {
    $('#nextCard').innerHTML = '<div class="eyebrow">Next cart</div><div class="muted">Connecting to carts…</div>';
    return;
  }
  const stop = state.stops[state.from];
  const best = state.carts.map((c) => ({ c, eta: etaTo(c, state.from) })).sort((a, b) => a.eta - b.eta)[0];
  $('#nextCard').innerHTML = `
    <div class="eyebrow">Next cart at ${esc(stop.name)}</div>
    <div class="hero-row">
      <div class="big">${best.eta === 0 ? 'Arriving' : best.eta + ' min'}</div>
      <span class="chip">${esc(best.c.name)}</span>
    </div>
    <div class="muted small"><span class="dot"></span>${best.c.source === 'driver GPS' ? 'Driver GPS' : 'Simulated position'} · ${best.c.seats} seats per cart</div>`;
  $('#fallbackCarts').innerHTML = state.carts.map((c) => `
    <div class="row-item">
      <div class="grow"><b>${esc(c.name)}</b>
        <div class="muted small">${c.lat.toFixed(5)}, ${c.lng.toFixed(5)} · next ${esc(c.nextStop)}</div>
      </div>
    </div>`).join('');
}

function renderTimetable() {
  $('#timetableList').innerHTML = state.stops.map((s) => {
    const next = state.carts.map((c) => ({ c, eta: etaTo(c, s.id) })).sort((a, b) => a.eta - b.eta)[0];
    const line = next ? `${esc(next.c.name)} · ${next.eta === 0 ? 'arriving now' : 'in ' + next.eta + ' min'}` : 'No cart online';
    return `<div class="row-item"><span class="block">${esc(s.block)}</span>
      <div class="grow"><b>${esc(s.name)}</b><div class="muted small">${line}</div></div></div>`;
  }).join('');
}

// ---------- Book a seat ----------
let tripsReq = 0;
let tripsSig = '';
async function loadTrips(force) {
  const from = Number($('#bookFrom').value);
  const to = Number($('#bookTo').value);
  if (from === to) {
    state.trips = [];
    tripsSig = '';
    $('#trips').innerHTML = '<div class="card glass empty">Pick two different stops</div>';
    return;
  }
  const mine = ++tripsReq;
  const { trips } = await api(`/api/trips?stop=${from}`);
  if (mine !== tripsReq) return; // a newer request already won
  state.trips = trips;
  // Only redraw when something visible changed, so taps are not lost to the 2-second refresh
  const sig = trips.map((t) => `${t.key}:${t.taken.join(',')}:${t.etaMin}`).join('|') + '#' + state.selectedTrip;
  if (!force && sig === tripsSig) return;
  tripsSig = sig;
  renderTrips();
}

function renderTrips() {
  if (!state.trips.length) {
    $('#trips').innerHTML = '<div class="card glass empty">No carts on this route right now</div>';
    return;
  }
  const seatNumbers = Array.from({ length: state.meta.seats }, (_, i) => i + 1);
  $('#trips').innerHTML = state.trips.map((t) => {
    const free = state.meta.seats - t.taken.length;
    const full = free <= 0;
    const open = state.selectedTrip === t.key;
    const seats = seatNumbers.map((n) => {
      const taken = t.taken.includes(n);
      return `<button class="seat ${taken ? 'taken' : ''}" data-seat="${n}" data-key="${esc(t.key)}" ${taken ? 'disabled' : ''}>${n}</button>`;
    }).join('');
    const eta = t.etaMin === 0 ? 'now' : 'in ' + t.etaMin + ' min';
    return `
      <div class="card glass trip ${full ? 'full' : ''}">
        <div class="trip-head">
          <div>
            <div class="trip-name">${esc(t.cartName)}</div>
            <div class="muted small">Arrives ${fmtTime(t.arrivalMs)} · ${eta}</div>
          </div>
          <span class="chip">${free} free</span>
        </div>
        ${open && !full
          ? `<div class="seats">${seats}</div><p class="muted small">Tap a free seat to book · ${rs(state.meta.fare)} from wallet</p>`
          : `<button class="btn ghost" data-open="${esc(t.key)}" ${full ? 'disabled' : ''}>${full ? 'Full' : 'Choose seat'}</button>`}
      </div>`;
  }).join('');
}

async function bookSeat(key, seat) {
  const trip = state.trips.find((t) => t.key === key);
  if (!trip) return;
  try {
    const r = await api('/api/bookings', {
      method: 'POST',
      body: { cartId: trip.cartId, stop: Number($('#bookFrom').value), to: Number($('#bookTo').value), key, seat },
    });
    state.user.balance = r.balance;
    updateBalance();
    state.selectedTrip = null;
    toast(`Seat ${r.booking.seat} booked on ${trip.cartName}. ${rs(r.booking.fare)} deducted`);
    await loadTrips(true);
  } catch (e) {
    toast(e.message);
    if (/Insufficient/i.test(e.message)) go('wallet');
    loadTrips(true).catch(() => {});
  }
}

// ---------- Take a ride by cart code ----------
function setCodeMsg(msg, kind) {
  const el = $('#codeMsg');
  el.textContent = msg;
  el.style.color = kind === 'ok' ? 'var(--green)' : kind === 'bad' ? 'var(--red)' : '';
}

const ride = { code: '', cartName: '', fare: 0, persons: 1, luggage: 0 };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function renderDemo() {
  const d = state.meta && state.meta.demo;
  if (!d) return;
  $('#demoCode').textContent = d.code;
  $('#demoName').textContent = d.cartName;
  $('#demoBox').classList.remove('hidden');
}

function fillDemo() {
  const d = state.meta && state.meta.demo;
  if (!d) return;
  $('#cartCode').value = d.code;
  setCodeMsg('Demo ID filled in. Tap Continue', 'ok');
}

function resetRide() {
  ride.code = ''; ride.cartName = ''; ride.fare = 0; ride.persons = 1; ride.luggage = 0;
  if ($('#cartCode')) $('#cartCode').value = '';
  if ($('#rideStep1')) $('#rideStep1').classList.remove('hidden');
  if ($('#rideStep2')) $('#rideStep2').classList.add('hidden');
  if ($('#codeMsg')) setCodeMsg('', '');
}

function renderRideForm() {
  $('#rideCartName').textContent = ride.cartName;
  $('#rideFareChip').textContent = rs(ride.fare) + ' per ride';
  $('#personsVal').textContent = ride.persons;
  $('#luggageVal').textContent = ride.luggage;
  $('#confirmRideBtn').textContent = `Start ride · ${rs(ride.fare)}`;
}

function adjustRide(field, delta) {
  if (field === 'persons') ride.persons = clamp(ride.persons + delta, 1, state.meta.seats);
  if (field === 'luggage') ride.luggage = clamp(ride.luggage + delta, 0, state.meta.maxLuggage);
  renderRideForm();
}

async function checkRideCode() {
  const code = $('#cartCode').value.trim();
  if (!/^\d{4}$/.test(code)) return setCodeMsg('Enter the 4-digit cart ID', 'bad');
  try {
    const r = await api(`/api/rides/cart?code=${encodeURIComponent(code)}`);
    ride.code = code;
    ride.cartName = r.cart.name;
    ride.fare = r.fare;
    ride.persons = 1;
    ride.luggage = 0;
    renderRideForm();
    $('#rideStep1').classList.add('hidden');
    $('#rideStep2').classList.remove('hidden');
    setCodeMsg('', '');
    $('.main').scrollTop = 0;
  } catch (e) { setCodeMsg(e.message, 'bad'); }
}

async function confirmRide() {
  if (!ride.code) return resetRide();
  const summary = `${ride.persons} ${ride.persons === 1 ? 'person' : 'people'}, ${ride.luggage} ${ride.luggage === 1 ? 'bag' : 'bags'}`;
  try {
    const r = await api('/api/rides/board', {
      method: 'POST',
      body: { code: ride.code, persons: ride.persons, luggage: ride.luggage },
    });
    state.user.balance = r.balance;
    updateBalance();
    const name = r.ride.cartName;
    resetRide();
    setCodeMsg(`Ride started on ${name} · ${summary}. ${rs(r.ride.fare)} deducted.`, 'ok');
    toast('Enjoy your ride');
  } catch (e) {
    toast(e.message);
    if (/Insufficient/i.test(e.message)) go('wallet');
    if (/Invalid cart/i.test(e.message)) resetRide();
  }
}

// ---------- Wallet ----------
function updateBalance() {
  const b = state.user ? state.user.balance : 0;
  $('#balTop').textContent = b;
  $('#walletBig').textContent = rs(b);
}

function setupWallet() {
  $('#topupNote').textContent = cfg.razorpayKeyId
    ? 'Secure payment via Razorpay. Refunds are not possible once paid.'
    : 'Test mode: money is added instantly. No payment gateway is configured.';
}

async function loadWallet() {
  const { balance, txns } = await api('/api/wallet');
  state.user.balance = balance;
  updateBalance();
  $('#txnList').innerHTML = txns.length ? txns.map((t) => `
    <div class="row-item">
      <div class="grow"><div>${esc(t.note)}</div><div class="muted small">${fmtDate(t.at)}</div></div>
      <b class="${t.type === 'credit' ? 'pos' : 'neg'}">${t.type === 'credit' ? '+' : '−'}${rs(t.amount)}</b>
    </div>`).join('') : empty('No transactions yet');
}

async function addMoney() {
  const amount = Math.round(Number($('#topupAmt').value));
  if (!(amount >= 10 && amount <= 5000)) return toast('Enter an amount between ₹10 and ₹5000');
  try {
    if (!cfg.razorpayKeyId) {
      const r = await api('/api/wallet/topup-dev', { method: 'POST', body: { amount } });
      state.user.balance = r.balance;
      updateBalance();
      toast(`${rs(amount)} added (test mode)`);
      return loadWallet();
    }
    const order = await api('/api/wallet/order', { method: 'POST', body: { amount } });
    await loadScript('https://checkout.razorpay.com/v1/checkout.js');
    const rzp = new window.Razorpay({
      key: order.keyId,
      amount: order.amount,
      currency: 'INR',
      order_id: order.orderId,
      name: 'LPU Shuttle',
      description: 'Wallet top-up',
      prefill: { name: order.name, email: order.email },
      theme: { color: '#ff7a1a' },
      handler: async (resp) => {
        try {
          await api('/api/wallet/verify', {
            method: 'POST',
            body: { orderId: resp.razorpay_order_id, paymentId: resp.razorpay_payment_id, signature: resp.razorpay_signature },
          });
          toast('Wallet credited');
          loadWallet();
        } catch (e) { toast(e.message); }
      },
    });
    rzp.open();
  } catch (e) { toast(e.message); }
}

// ---------- Rides and bookings ----------
async function loadRides() {
  const list = $('#ridesList');
  if (state.ridesTab === 'bookings') {
    const { bookings } = await api('/api/bookings');
    list.innerHTML = bookings.length ? bookings.map((b) => {
      const cancellable = b.status === 'active' && b.arrivalMs > Date.now();
      return `
        <div class="card glass item">
          <div class="item-head">
            <div>
              <div class="trip-name">${esc(b.cartName)} · Seat ${b.seat}</div>
              <div class="muted small">${fmtDate(b.arrivalMs)} · ${esc(state.stops[b.from].name)} → ${esc(state.stops[b.to].name)}</div>
            </div>
            <span class="status ${esc(b.status)}">${esc(b.status)}</span>
          </div>
          ${cancellable ? `<button class="btn ghost sm toolbar-gap" data-cancel="${b.id}">Cancel and refund ${rs(b.fare)}</button>` : ''}
        </div>`;
    }).join('') : empty('No bookings yet. Book a seat from the Book tab');
  } else {
    const { rides } = await api('/api/rides');
    list.innerHTML = rides.length ? rides.map((r) => `
      <div class="card glass item">
        <div class="item-head">
          <div>
            <div class="trip-name">${esc(r.cartName)}</div>
            <div class="muted small">${fmtDate(r.at)} · balance after ${rs(r.balanceAfter)}</div>
          </div>
          <b class="neg">−${rs(r.fare)}</b>
        </div>
      </div>`).join('') : empty('No rides yet');
  }
}

async function cancelBooking(id) {
  if (!confirm('Cancel this seat? The fare will be refunded to your wallet.')) return;
  try {
    const r = await api(`/api/bookings/${id}/cancel`, { method: 'POST' });
    state.user.balance = r.balance;
    updateBalance();
    toast('Seat cancelled. Fare refunded');
    loadRides();
  } catch (e) { toast(e.message); }
}

// ---------- Lost and found ----------
async function loadLost() {
  const { items } = await api('/api/lost');
  $('#lostList').innerHTML = items.length ? items.map((i) => `
    <div class="card glass item">
      <div class="trip-name">${esc(i.item)}</div>
      <div class="muted small">${esc(i.stop)} · ${fmtDate(i.createdAt)} · ${esc(i.status)}</div>
      ${i.details ? `<div class="small toolbar-gap">${esc(i.details)}</div>` : ''}
    </div>`).join('') : empty('No reports yet');
}

async function submitLost() {
  const item = $('#lostItem').value.trim();
  if (!item) return toast('Describe the item first');
  try {
    await api('/api/lost', {
      method: 'POST',
      body: { item, stop: Number($('#lostStop').value), details: $('#lostDetails').value },
    });
    $('#lostItem').value = '';
    $('#lostDetails').value = '';
    toast('Report submitted');
    loadLost();
  } catch (e) { toast(e.message); }
}

// ---------- Profile ----------
function renderUser() {
  const u = state.user;
  if (!u) return;
  const ini = initials(u.name);
  $('#avatar').textContent = ini;
  $('#profAvatar').textContent = ini;
  $('#drawerName').textContent = u.name;
  $('#drawerUsername').textContent = '@' + (u.username || '');
  $('#profName').textContent = u.name;
  $('#profUsername').textContent = '@' + (u.username || '');
  updateBalance();
}

// ---------- Navigation ----------
function toggleDrawer(open) {
  $('#drawer').classList.toggle('open', open);
  $('#scrim').classList.toggle('show', open);
}

function go(view) {
  state.view = view;
  $$('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === view));
  $$('.tab, .drawer nav button').forEach((b) => b.classList.toggle('on', b.dataset.go === view));
  toggleDrawer(false);
  $('.main').scrollTop = 0;

  const loaders = {
    home: () => { renderHome(); },
    book: () => {
      $('#bookFrom').value = String(state.from);
      $('#bookTo').value = String((state.from + 1) % state.stops.length);
      return loadTrips(true);
    },
    take: resetRide,
    wallet: loadWallet,
    rides: loadRides,
    timetable: renderTimetable,
    lost: loadLost,
    profile: renderUser,
  };
  const run = loaders[view];
  if (run) Promise.resolve().then(run).catch((e) => toast(e.message));
}

// ---------- Events ----------
document.addEventListener('click', (e) => {
  const t = (sel) => e.target.closest(sel);
  let el;
  if ((el = t('[data-go]'))) return go(el.dataset.go);
  if ((el = t('[data-stop]'))) return setFrom(el.dataset.stop);
  if ((el = t('[data-rtab]'))) {
    state.ridesTab = el.dataset.rtab;
    $$('[data-rtab]').forEach((b) => b.classList.toggle('on', b === el));
    return loadRides();
  }
  if ((el = t('[data-amt]'))) { $('#topupAmt').value = el.dataset.amt; return; }
  if ((el = t('[data-adj]'))) { const [field, d] = el.dataset.adj.split(':'); return adjustRide(field, Number(d)); }
  if ((el = t('[data-cancel]'))) return cancelBooking(el.dataset.cancel);
  if ((el = t('[data-open]'))) { state.selectedTrip = el.dataset.open; tripsSig = ''; return renderTrips(); }
  if ((el = t('[data-seat]'))) {
    if (!el.disabled) bookSeat(el.dataset.key, Number(el.dataset.seat));
  }
});

$('#menuBtn').onclick = () => toggleDrawer(true);
$('#scrim').onclick = () => toggleDrawer(false);
$('#loginTab').onclick = () => setAuthMode('login');
$('#registerTab').onclick = () => setAuthMode('register');
$('#loginBtn').onclick = once(login);
$('#registerBtn').onclick = once(register);
$('#loginPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') once(login)(); });
$('#registerPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') once(register)(); });
$('#signout').onclick = async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* already signed out */ }
  signOut();
};
$('#homeFrom').onchange = (e) => setFrom(e.target.value);
$('#homeSearch').oninput = e => filterStopSelects(e.target.value, ['#homeFrom']);
$('#bookSearch').oninput = e => filterStopSelects(e.target.value, ['#bookFrom', '#bookTo']);
$('#themeToggle').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
applyTheme(localStorage.getItem('lpu_theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
$('#bookFrom').onchange = () => {
  const n = state.stops.length;
  if ($('#bookFrom').value === $('#bookTo').value) $('#bookTo').value = String((Number($('#bookFrom').value) + 1) % n);
  state.selectedTrip = null;
  loadTrips(true).catch((err) => toast(err.message));
};
$('#bookTo').onchange = () => loadTrips(true).catch((err) => toast(err.message));
$('#checkCodeBtn').onclick = once(checkRideCode);
$('#confirmRideBtn').onclick = once(confirmRide);
$('#rideBack').onclick = () => resetRide();
$('#useDemo').onclick = fillDemo;
$('#cartCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') once(checkRideCode)(); });
$('#topupBtn').onclick = once(addMoney);
$('#lostSend').onclick = once(submitLost);
$('#cartCode').oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4); };

boot();
})();
