// LPU Shuttle backend. Zero npm dependencies; requires Node.js 22.13+.
// Run: node server.js   then open http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_FILE = process.env.DATABASE_PATH || path.join(__dirname, 'lpu-shuttle.sqlite');
const sqlite = new DatabaseSync(DB_FILE);
sqlite.exec('CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)');

const GOOGLE_MAPS_KEY = process.env.GOOGLE_MAPS_API_KEY || '';
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';

const FARE = 15;          // ₹ per ride or seat
const SEATS = 6;          // seats per cart
const MAX_LUGGAGE = 10;   // bags per ride
const SEG_MIN = 3;        // minutes shown to users per hop between stops
const SEG_MS = 20000;     // real milliseconds per hop (demo speed)
const CAMPUS_BOX = { minLat: 31.2, maxLat: 31.3, minLng: 75.6, maxLng: 75.8 };

// Stop coordinates are demo placeholders from the supplied project. Verify each
// exact on-campus pin before relying on route geometry for real passenger navigation.
const STOPS = [
  { id: 0, name: 'Main Gate',      block: 'Gate',   lat: 31.2531, lng: 75.7037 },
  { id: 1, name: 'Uni Mall',       block: 'Mall',   lat: 31.2550, lng: 75.7019 },
  { id: 2, name: 'Block 34',       block: 'B34',    lat: 31.2567, lng: 75.7045 },
  { id: 3, name: 'Block 38',       block: 'B38',    lat: 31.2574, lng: 75.7077 },
  { id: 4, name: 'Hostel BH-1',    block: 'BH1',    lat: 31.2556, lng: 75.7098 },
  { id: 5, name: 'Sports Complex', block: 'Sports', lat: 31.2530, lng: 75.7080 },
];
const N = STOPS.length;

// ---------- storage (JSON file; swap for a real database in production) ----------
function freshDb() {
  return {
    nextId: 1,
    users: [], sessions: {}, bookings: [], rides: [], txns: [], lost: [], paidOrders: [],
    carts: [
      { id: 1, name: 'Cart 1', code: '1001', p: 0.5 },
      { id: 2, name: 'Cart 2', code: '1002', p: 2.5 },
      { id: 3, name: 'Cart 3', code: '1003', p: 4.5 },
    ],
  };
}
let db;
const savedState = sqlite.prepare('SELECT payload FROM app_state WHERE id = 1').get();
if (savedState) {
  db = Object.assign(freshDb(), JSON.parse(savedState.payload));
} else {
  try { db = Object.assign(freshDb(), JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8'))); }
  catch { db = freshDb(); }
}
// t = total hops travelled (never wraps), p = position on the loop.
for (const c of db.carts) if (typeof c.t !== 'number') c.t = c.p || 0;
const saveState = sqlite.prepare(`INSERT INTO app_state(id,payload,updated_at) VALUES(1,?,CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=CURRENT_TIMESTAMP`);
const save = () => { try { saveState.run(JSON.stringify(db)); } catch (e) { console.error('Could not save SQLite database:', e.message); } };
if (!savedState) save();
const newId = () => db.nextId++;
const liveGps = new Map(); // cartId -> { lat, lng, at } reported by a driver's phone

// ---------- simulated cart movement ----------
// p is the cart's position along the loop, in stop units (0 = Main Gate).
let lastTick = Date.now();
setInterval(() => {
  const t = Date.now();
  const hops = (t - lastTick) / SEG_MS;
  lastTick = t;
  for (const c of db.carts) { c.t += hops; c.p = c.t % N; }
}, 250);
setInterval(save, 15000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { save(); try { sqlite.close(); } catch {} process.exit(0); });

const mod = (a, n) => ((a % n) + n) % n;
const hopsTo = (cart, stop) => mod(stop - cart.t, N);

function cartOut(c) {
  const i = Math.floor(c.p) % N, f = c.p - Math.floor(c.p);
  const a = STOPS[i], b = STOPS[(i + 1) % N];
  const live = liveGps.get(c.id);
  const useLive = live && Date.now() - live.at < 30000;
  return {
    id: c.id, name: c.name, seats: SEATS, p: c.p,
    lat: useLive ? live.lat : a.lat + (b.lat - a.lat) * f,
    lng: useLive ? live.lng : a.lng + (b.lng - a.lng) * f,
    source: useLive ? 'driver GPS' : 'simulated',
    nextStop: STOPS[Math.ceil(c.p) % N].name,
  };
}

// Upcoming passes of a cart through a stop. A pass key identifies one trip, so seats can be booked on it.
function takenSeats(key) {
  return db.bookings.filter(b => b.key === key && b.status === 'active').map(b => b.seat);
}
function passes(cart, stop, count = 3) {
  const h = hopsTo(cart, stop);
  const out = [];
  for (let k = 0; k < count; k++) {
    const arrivalMs = Date.now() + (h + k * N) * SEG_MS;
    const visit = Math.round((cart.t + h + k * N - stop) / N);
    const key = `${cart.id}-${stop}-${visit}`;
    out.push({
      key, cartId: cart.id, cartName: cart.name, stop, arrivalMs,
      etaMin: Math.ceil((h + k * N) * SEG_MIN), taken: takenSeats(key),
    });
  }
  return out;
}

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1e6) { req.destroy(); reject(new HttpError(413, 'Payload too large')); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
const bearer = req => (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
function currentUser(req) {
  const uid = db.sessions[bearer(req)];
  return uid ? db.users.find(u => u.id === uid) || null : null;
}
const publicUser = u => ({ id: u.id, name: u.name, username: u.username || '', balance: u.balance });
function txn(user, type, amount, note) {
  db.txns.push({ id: newId(), userId: user.id, type, amount, note, at: Date.now() });
}
const parseAmount = v => {
  const n = Math.round(Number(v));
  if (!(n >= 10 && n <= 5000)) fail(400, 'Enter an amount between ₹10 and ₹5000');
  return n;
};
const hits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const rec = hits.get(key);
  if (!rec || rec.reset < now) { hits.set(key, { n: 1, reset: now + windowMs }); return; }
  if (++rec.n > max) fail(429, 'Too many attempts. Please wait a few minutes and try again');
}
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (v.reset < n) hits.delete(k); }, 60000).unref();
const ipOf = req => req.socket.remoteAddress || 'unknown';

// Razorpay REST call (used only when keys are configured)
function razorpay(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = https.request({
      hostname: 'api.razorpay.com', path: apiPath, method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        Authorization: 'Basic ' + Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64'),
      },
    }, r => {
      let d = '';
      r.on('data', c => { d += c; });
      r.on('end', () => {
        let j = {};
        try { j = JSON.parse(d); } catch { /* keep empty */ }
        if (r.statusCode < 300) resolve(j);
        else reject(new HttpError(502, j.error?.description || 'Payment gateway error'));
      });
    });
    req.on('error', () => reject(new HttpError(502, 'Payment gateway unreachable')));
    req.end(payload);
  });
}

// ---------- API ----------
async function api(req, res, url) {
  const { method } = req;
  const p = url.pathname;

  // Public config for the browser (Maps key is safe to expose; restrict it by HTTP referrer in Google Cloud)
  if (method === 'GET' && p === '/config.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`window.APP_CONFIG=${JSON.stringify({ googleMapsKey: GOOGLE_MAPS_KEY, razorpayKeyId: RAZORPAY_KEY_ID })};`);
  }

  // Username/password authentication. Passwords are stored as salted scrypt hashes in SQLite-backed app state.
  if (method === 'POST' && p === '/api/auth/register') {
    rateLimit('register:' + ipOf(req), 8, 10 * 60 * 1000);
    const { name, username, password } = await readBody(req);
    const cleanName = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 50);
    const cleanUsername = String(username || '').trim().toLowerCase();
    if (cleanName.length < 2) fail(400, 'Enter your full name');
    if (!/^[a-z0-9_]{4,20}$/.test(cleanUsername)) fail(400, 'Username must be 4–20 characters (letters, numbers or underscore)');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) fail(400, 'Password must be 8–128 characters');
    if (db.users.some(u => u.username === cleanUsername)) fail(409, 'That username is already taken');
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');
    const user = { id: newId(), name: cleanName, username: cleanUsername, passwordSalt: salt, passwordHash, balance: 0 };
    db.users.push(user);
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = user.id;
    save();
    return send(res, 201, { token, user: publicUser(user) });
  }

  if (method === 'POST' && p === '/api/auth/login') {
    rateLimit('login:' + ipOf(req), 10, 10 * 60 * 1000);
    const { username, password } = await readBody(req);
    const cleanUsername = String(username || '').trim().toLowerCase();
    const user = db.users.find(u => u.username === cleanUsername && u.passwordSalt && u.passwordHash);
    if (!user || typeof password !== 'string') fail(401, 'Incorrect username or password');
    const candidate = crypto.scryptSync(password, user.passwordSalt, 64);
    const stored = Buffer.from(user.passwordHash, 'hex');
    if (stored.length !== candidate.length || !crypto.timingSafeEqual(candidate, stored)) {
      fail(401, 'Incorrect username or password');
    }
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions[token] = user.id;
    save();
    return send(res, 200, { token, user: publicUser(user) });
  }

  // Driver phone reports its GPS. The 4-digit cart code authenticates it (see README for hardening).
  if (method === 'POST' && p === '/api/driver/gps') {
    const { code, lat, lng } = await readBody(req);
    const cart = db.carts.find(c => c.code === String(code));
    if (!cart) { rateLimit('gpsbad:' + ipOf(req), 10, 10 * 60 * 1000); fail(404, 'Unknown cart code'); }
    const la = Number(lat), ln = Number(lng);
    if (!(la >= CAMPUS_BOX.minLat && la <= CAMPUS_BOX.maxLat && ln >= CAMPUS_BOX.minLng && ln <= CAMPUS_BOX.maxLng)) {
      fail(400, 'Position is outside the campus');
    }
    liveGps.set(cart.id, { lat: la, lng: ln, at: Date.now() });
    return send(res, 200, { ok: true });
  }

  // Everything below needs a signed-in passenger
  const user = currentUser(req);
  if (!user) fail(401, 'Please sign in');

  if (method === 'POST' && p === '/api/auth/logout') {
    delete db.sessions[bearer(req)];
    save();
    return send(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/me') return send(res, 200, { user: publicUser(user) });
  if (method === 'GET' && p === '/api/meta') {
    const demoCart = db.carts[0];
    const demo = process.env.NODE_ENV === 'production' || !demoCart ? null : { cartName: demoCart.name, code: demoCart.code };
    return send(res, 200, { stops: STOPS, segMin: SEG_MIN, seats: SEATS, fare: FARE, maxLuggage: MAX_LUGGAGE, demo });
  }
  if (method === 'GET' && p === '/api/carts') {
    return send(res, 200, { carts: db.carts.map(cartOut), serverTime: Date.now() });
  }
  if (method === 'GET' && p === '/api/trips') {
    const stop = Number(url.searchParams.get('stop'));
    if (!Number.isInteger(stop) || stop < 0 || stop >= N) fail(400, 'Invalid stop');
    const trips = db.carts
      .flatMap(c => passes(c, stop, 3))
      .sort((a, b) => a.arrivalMs - b.arrivalMs)
      .slice(0, 9);
    return send(res, 200, { trips });
  }

  // Seat booking
  if (method === 'POST' && p === '/api/bookings') {
    const { cartId, stop, to, key, seat } = await readBody(req);
    const cart = db.carts.find(c => c.id === Number(cartId));
    const from = Number(stop), dest = Number(to);
    if (!cart || !Number.isInteger(from) || !Number.isInteger(dest) || from < 0 || dest < 0 ||
        from >= N || dest >= N || from === dest) {
      fail(400, 'Choose two different stops');
    }
    // Re-derive the trip on the server so a client cannot invent trips
    const trip = passes(cart, from, 3).find(t => t.key === key);
    if (!trip) fail(409, 'That trip has already left. Pick another');
    if (trip.taken.length >= SEATS) fail(409, 'This cart is full');
    if (db.bookings.some(b => b.userId === user.id && b.key === key && b.status === 'active')) {
      fail(409, 'You already booked this trip');
    }
    let seatNo = Number(seat);
    if (!seatNo) seatNo = Array.from({ length: SEATS }, (_, i) => i + 1).find(n => !trip.taken.includes(n));
    if (!Number.isInteger(seatNo) || seatNo < 1 || seatNo > SEATS || trip.taken.includes(seatNo)) {
      fail(409, 'That seat is already taken');
    }
    if (user.balance < FARE) fail(402, `Insufficient balance. Top up at least ₹${FARE}`);
    user.balance -= FARE;
    const booking = {
      id: newId(), userId: user.id, key, cartId: cart.id, cartName: cart.name,
      from, to: dest, arrivalMs: trip.arrivalMs, seat: seatNo, fare: FARE, status: 'active', createdAt: Date.now(),
    };
    db.bookings.push(booking);
    txn(user, 'debit', FARE, `Seat ${seatNo} · ${cart.name}`);
    save();
    return send(res, 201, { booking, balance: user.balance });
  }
  if (method === 'GET' && p === '/api/bookings') {
    const bookings = db.bookings.filter(b => b.userId === user.id).sort((a, b) => b.createdAt - a.createdAt);
    return send(res, 200, { bookings });
  }
  const cancel = p.match(/^\/api\/bookings\/(\d+)\/cancel$/);
  if (method === 'POST' && cancel) {
    const b = db.bookings.find(x => x.id === Number(cancel[1]) && x.userId === user.id);
    if (!b) fail(404, 'Booking not found');
    if (b.status !== 'active') fail(409, 'Already cancelled');
    if (b.arrivalMs < Date.now()) fail(409, 'This trip has already departed');
    b.status = 'cancelled';
    user.balance += b.fare;
    txn(user, 'credit', b.fare, `Refund · Seat ${b.seat} · ${b.cartName}`);
    save();
    return send(res, 200, { booking: b, balance: user.balance });
  }

  // Ride by cart ID: step 1 checks the cart, step 2 starts the ride with passengers and luggage
  if (method === 'GET' && p === '/api/rides/cart') {
    const code = String(url.searchParams.get('code') || '').trim();
    const cart = db.carts.find(c => c.code === code);
    if (!cart) { rateLimit('boardbad:' + user.id, 5, 10 * 60 * 1000); fail(404, 'Invalid cart ID. Check the code on the cart'); }
    return send(res, 200, { cart: { id: cart.id, name: cart.name }, fare: FARE, balance: user.balance });
  }
  if (method === 'POST' && p === '/api/rides/board') {
    const { code, persons, luggage } = await readBody(req);
    const cart = db.carts.find(c => c.code === String(code || '').trim());
    if (!cart) { rateLimit('boardbad:' + user.id, 5, 10 * 60 * 1000); fail(404, 'Invalid cart ID. Check the code on the cart'); }
    const pax = Number(persons), bags = Number(luggage);
    if (!Number.isInteger(pax) || pax < 1 || pax > SEATS) fail(400, `Passengers must be between 1 and ${SEATS}`);
    if (!Number.isInteger(bags) || bags < 0 || bags > MAX_LUGGAGE) fail(400, `Luggage must be between 0 and ${MAX_LUGGAGE} bags`);
    if (user.balance < FARE) fail(402, `Insufficient balance. Top up at least ₹${FARE} first`);
    user.balance -= FARE;
    const ride = {
      id: newId(), userId: user.id, cartId: cart.id, cartName: cart.name, fare: FARE,
      persons: pax, luggage: bags, at: Date.now(), balanceAfter: user.balance,
    };
    db.rides.push(ride);
    txn(user, 'debit', FARE, `Ride · ${cart.name} · ${pax} ${pax === 1 ? 'person' : 'people'}, ${bags} ${bags === 1 ? 'bag' : 'bags'}`);
    save();
    return send(res, 201, { ride, balance: user.balance });
  }
  if (method === 'GET' && p === '/api/rides') {
    return send(res, 200, { rides: db.rides.filter(r => r.userId === user.id).sort((a, b) => b.at - a.at) });
  }

  // Wallet
  if (method === 'GET' && p === '/api/wallet') {
    const txns = db.txns.filter(t => t.userId === user.id).sort((a, b) => b.at - a.at).slice(0, 50);
    return send(res, 200, { balance: user.balance, txns });
  }
  if (method === 'POST' && p === '/api/wallet/topup-dev') {
    // Test-only credit. Disabled once Razorpay is configured, and always disabled in production.
    if (RAZORPAY_KEY_ID || process.env.NODE_ENV === 'production') fail(403, 'Use the payment gateway to add money');
    const { amount } = await readBody(req);
    const amt = parseAmount(amount);
    user.balance += amt;
    txn(user, 'credit', amt, 'Test top-up');
    save();
    return send(res, 200, { balance: user.balance });
  }
  if (method === 'POST' && p === '/api/wallet/order') {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) fail(503, 'Online payments are not configured');
    const { amount } = await readBody(req);
    const amt = parseAmount(amount);
    const order = await razorpay('POST', '/v1/orders', {
      amount: amt * 100, currency: 'INR', receipt: `w${user.id}-${Date.now()}`, notes: { userId: String(user.id) },
    });
    return send(res, 200, {
      orderId: order.id, amount: order.amount, keyId: RAZORPAY_KEY_ID, name: user.name, email: user.email || '',
    });
  }
  if (method === 'POST' && p === '/api/wallet/verify') {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) fail(503, 'Online payments are not configured');
    const { orderId, paymentId, signature } = await readBody(req);
    if (typeof orderId !== 'string' || typeof paymentId !== 'string' || typeof signature !== 'string') {
      fail(400, 'Missing payment details');
    }
    const expected = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    const valid = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
    if (!valid) fail(400, 'Payment signature mismatch');
    if (db.paidOrders.includes(orderId)) fail(409, 'Payment already credited');
    db.paidOrders.push(orderId); // reserve first so two parallel requests cannot both credit
    try {
      const order = await razorpay('GET', `/v1/orders/${encodeURIComponent(orderId)}`);
      if (String(order.notes?.userId) !== String(user.id)) fail(403, 'This order does not belong to you');
      if (order.status !== 'paid') fail(402, 'Payment is not completed yet');
      const rupees = order.amount_paid / 100;
      user.balance += rupees;
      txn(user, 'credit', rupees, 'Razorpay top-up');
      save();
      return send(res, 200, { balance: user.balance });
    } catch (e) {
      db.paidOrders = db.paidOrders.filter(o => o !== orderId);
      throw e;
    }
  }

  // Lost & found
  if (method === 'GET' && p === '/api/lost') {
    return send(res, 200, { items: db.lost.filter(l => l.userId === user.id).sort((a, b) => b.createdAt - a.createdAt) });
  }
  if (method === 'POST' && p === '/api/lost') {
    const { item, stop, details } = await readBody(req);
    if (!String(item || '').trim()) fail(400, 'Describe the item');
    const rec = {
      id: newId(), userId: user.id, item: String(item).trim().slice(0, 80),
      stop: STOPS[Number(stop)]?.name || 'Unknown', details: String(details || '').slice(0, 400),
      status: 'open', createdAt: Date.now(),
    };
    db.lost.push(rec);
    save();
    return send(res, 201, { item: rec });
  }

  fail(404, 'Not found');
}

// ---------- static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
function serveStatic(res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/') || url.pathname === '/config.js') await api(req, res, url);
    else serveStatic(res, url.pathname);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) send(res, status, { error: err instanceof HttpError ? err.message : 'Server error' });
  }
}).on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Stop the other server or set PORT to another number.` : e);
  process.exit(1);
}).listen(PORT, () => console.log(`LPU Shuttle running at http://localhost:${PORT}`));
