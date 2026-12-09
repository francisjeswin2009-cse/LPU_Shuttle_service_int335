// LPU Shuttle API on Netlify Functions, backed by Netlify Database.
import type { Config, Context } from "@netlify/functions";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { bookings, cartGps, lostItems, paidOrders, rateLimits, rides, sessions, txns, users } from "../../db/schema.js";

const scrypt = promisify(crypto.scrypt) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

const GOOGLE_MAPS_KEY = process.env.GOOGLE_MAPS_API_KEY || "";
const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || "";
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || "";
const IS_PRODUCTION = process.env.NODE_ENV === "production";

const FARE = 15; // ₹ per ride or seat
const SEATS = 6; // seats per cart
const MAX_LUGGAGE = 10; // bags per ride
const SEG_MIN = 3; // minutes shown to users per hop between stops
const SEG_MS = 20000; // real milliseconds per hop (demo speed)
const CAMPUS_BOX = { minLat: 31.2, maxLat: 31.3, minLng: 75.6, maxLng: 75.8 };
// Carts move along the loop at a constant speed from this instant, so every function
// instance computes the same positions without keeping state in memory.
const EPOCH = Date.UTC(2026, 0, 1);

// Stop coordinates are demo placeholders. Verify each exact on-campus pin before real use.
const STOPS = [
  { id: 0, name: "Main Gate", block: "Gate", lat: 31.2531, lng: 75.7037 },
  { id: 1, name: "Uni Mall", block: "Mall", lat: 31.255, lng: 75.7019 },
  { id: 2, name: "Block 34", block: "B34", lat: 31.2567, lng: 75.7045 },
  { id: 3, name: "Block 38", block: "B38", lat: 31.2574, lng: 75.7077 },
  { id: 4, name: "Hostel BH-1", block: "BH1", lat: 31.2556, lng: 75.7098 },
  { id: 5, name: "Sports Complex", block: "Sports", lat: 31.253, lng: 75.708 },
];
const N = STOPS.length;
const CARTS = [
  { id: 1, name: "Cart 1", code: "1001", p0: 0.5 },
  { id: 2, name: "Cart 2", code: "1002", p0: 2.5 },
  { id: 3, name: "Cart 3", code: "1003", p0: 4.5 },
];
type Cart = (typeof CARTS)[number];

// ---------- helpers ----------
class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new HttpError(status, message);
};
const send = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function readBody(req: Request): Promise<Record<string, any>> {
  const text = await req.text();
  if (text.length > 1e6) fail(413, "Payload too large");
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : {};
  } catch {
    return fail(400, "Invalid JSON");
  }
}

const isUniqueViolation = (e: any) => e?.code === "23505" || e?.cause?.code === "23505";
const mod = (a: number, n: number) => ((a % n) + n) % n;
const cartT = (c: Cart, now = Date.now()) => c.p0 + (now - EPOCH) / SEG_MS; // total hops travelled
const hopsTo = (c: Cart, stop: number, now = Date.now()) => mod(stop - cartT(c, now), N);

async function rateLimit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const [row] = await db
    .insert(rateLimits)
    .values({ key, count: 1, resetAt: now + windowMs })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`CASE WHEN ${rateLimits.resetAt} < ${now} THEN 1 ELSE ${rateLimits.count} + 1 END`,
        resetAt: sql`CASE WHEN ${rateLimits.resetAt} < ${now} THEN ${now + windowMs} ELSE ${rateLimits.resetAt} END`,
      },
    })
    .returning({ count: rateLimits.count });
  if (row && row.count > max) fail(429, "Too many attempts. Please wait a few minutes and try again");
}

const publicUser = (u: typeof users.$inferSelect) => ({ id: u.id, name: u.name, username: u.username, balance: u.balance });
const addTxn = (userId: number, type: "credit" | "debit", amount: number, note: string) =>
  db.insert(txns).values({ userId, type, amount, note, at: Date.now() });
const parseAmount = (v: unknown) => {
  const n = Math.round(Number(v));
  if (!(n >= 10 && n <= 5000)) fail(400, "Enter an amount between ₹10 and ₹5000");
  return n;
};

async function createSession(userId: number) {
  const token = crypto.randomBytes(32).toString("hex");
  await db.insert(sessions).values({ token, userId, createdAt: Date.now() });
  return token;
}
const bearer = (req: Request) => (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
async function currentUser(req: Request) {
  const token = bearer(req);
  if (!token) return null;
  const [row] = await db
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.token, token))
    .limit(1);
  return row?.user ?? null;
}

// Atomically take money from the wallet; returns the new balance or null if it is too low.
async function charge(userId: number, amount: number) {
  const [row] = await db
    .update(users)
    .set({ balance: sql`${users.balance} - ${amount}` })
    .where(and(eq(users.id, userId), gte(users.balance, amount)))
    .returning({ balance: users.balance });
  return row ? row.balance : null;
}
async function credit(userId: number, amount: number) {
  const [row] = await db
    .update(users)
    .set({ balance: sql`${users.balance} + ${amount}` })
    .where(eq(users.id, userId))
    .returning({ balance: users.balance });
  return row.balance;
}

// ---------- carts and trips ----------
async function liveGps() {
  const rows = await db.select().from(cartGps).where(gte(cartGps.at, Date.now() - 30000));
  return new Map(rows.map((r) => [r.cartId, r]));
}

function cartOut(c: Cart, live: Map<number, typeof cartGps.$inferSelect>, now: number) {
  const p = mod(cartT(c, now), N);
  const i = Math.floor(p) % N, f = p - Math.floor(p);
  const a = STOPS[i], b = STOPS[(i + 1) % N];
  const gps = live.get(c.id);
  return {
    id: c.id, name: c.name, seats: SEATS, p,
    lat: gps ? gps.lat : a.lat + (b.lat - a.lat) * f,
    lng: gps ? gps.lng : a.lng + (b.lng - a.lng) * f,
    source: gps ? "driver GPS" : "simulated",
    nextStop: STOPS[Math.ceil(p) % N].name,
  };
}

// Upcoming passes of a cart through a stop. A pass key identifies one trip, so seats can be booked on it.
function passes(c: Cart, stop: number, count = 3, now = Date.now()) {
  const h = hopsTo(c, stop, now);
  const t = cartT(c, now);
  return Array.from({ length: count }, (_, k) => {
    const visit = Math.round((t + h + k * N - stop) / N);
    return {
      key: `${c.id}-${stop}-${visit}`, cartId: c.id, cartName: c.name, stop,
      arrivalMs: Math.round(now + (h + k * N) * SEG_MS),
      etaMin: Math.ceil((h + k * N) * SEG_MIN),
      taken: [] as number[],
    };
  });
}
async function withTakenSeats<T extends { key: string; taken: number[] }>(trips: T[]) {
  if (!trips.length) return trips;
  const rows = await db
    .select({ key: bookings.key, seat: bookings.seat })
    .from(bookings)
    .where(and(inArray(bookings.key, trips.map((t) => t.key)), eq(bookings.status, "active")));
  for (const t of trips) t.taken = rows.filter((r) => r.key === t.key).map((r) => r.seat);
  return trips;
}

// ---------- Razorpay (used only when keys are configured) ----------
async function razorpay(method: string, apiPath: string, body?: unknown) {
  let r: Response;
  try {
    r = await fetch(`https://api.razorpay.com${apiPath}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString("base64"),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    return fail(502, "Payment gateway unreachable");
  }
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) fail(502, j.error?.description || "Payment gateway error");
  return j;
}

// ---------- routes ----------
async function handle(req: Request, context: Context): Promise<Response> {
  const url = new URL(req.url);
  const { method } = req;
  const p = url.pathname.replace(/\/+$/, "") || "/";
  const ip = context.ip || "unknown";

  // Public config for the browser (the Maps key is safe to expose; restrict it by HTTP referrer in Google Cloud)
  if (method === "GET" && p === "/config.js") {
    return new Response(
      `window.APP_CONFIG=${JSON.stringify({ googleMapsKey: GOOGLE_MAPS_KEY, razorpayKeyId: RAZORPAY_KEY_ID })};`,
      { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" } },
    );
  }

  // Username/password authentication. Passwords are stored as salted scrypt hashes.
  if (method === "POST" && p === "/api/auth/register") {
    await rateLimit("register:" + ip, 8, 10 * 60 * 1000);
    const { name, username, password } = await readBody(req);
    const cleanName = String(name || "").trim().replace(/\s+/g, " ").slice(0, 50);
    const cleanUsername = String(username || "").trim().toLowerCase();
    if (cleanName.length < 2) fail(400, "Enter your full name");
    if (!/^[a-z0-9_]{4,20}$/.test(cleanUsername)) fail(400, "Username must be 4–20 characters (letters, numbers or underscore)");
    if (typeof password !== "string" || password.length < 8 || password.length > 128) fail(400, "Password must be 8–128 characters");
    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = (await scrypt(password, salt, 64)).toString("hex");
    let user: typeof users.$inferSelect;
    try {
      [user] = await db
        .insert(users)
        .values({ name: cleanName, username: cleanUsername, passwordSalt: salt, passwordHash, balance: 0, createdAt: Date.now() })
        .returning();
    } catch (e) {
      if (isUniqueViolation(e)) fail(409, "That username is already taken");
      throw e;
    }
    const token = await createSession(user.id);
    return send(201, { token, user: publicUser(user) });
  }

  if (method === "POST" && p === "/api/auth/login") {
    await rateLimit("login:" + ip, 10, 10 * 60 * 1000);
    const { username, password } = await readBody(req);
    const cleanUsername = String(username || "").trim().toLowerCase();
    const [user] = await db.select().from(users).where(eq(users.username, cleanUsername)).limit(1);
    if (!user || typeof password !== "string") return fail(401, "Incorrect username or password");
    const candidate = await scrypt(password, user.passwordSalt, 64);
    const stored = Buffer.from(user.passwordHash, "hex");
    if (stored.length !== candidate.length || !crypto.timingSafeEqual(candidate, stored)) {
      fail(401, "Incorrect username or password");
    }
    const token = await createSession(user.id);
    return send(200, { token, user: publicUser(user) });
  }

  // Driver phone reports its GPS. The 4-digit cart code authenticates it.
  if (method === "POST" && p === "/api/driver/gps") {
    const { code, lat, lng } = await readBody(req);
    const cart = CARTS.find((c) => c.code === String(code));
    if (!cart) {
      await rateLimit("gpsbad:" + ip, 10, 10 * 60 * 1000);
      return fail(404, "Unknown cart code");
    }
    const la = Number(lat), ln = Number(lng);
    if (!(la >= CAMPUS_BOX.minLat && la <= CAMPUS_BOX.maxLat && ln >= CAMPUS_BOX.minLng && ln <= CAMPUS_BOX.maxLng)) {
      fail(400, "Position is outside the campus");
    }
    const at = Date.now();
    await db
      .insert(cartGps)
      .values({ cartId: cart.id, lat: la, lng: ln, at })
      .onConflictDoUpdate({ target: cartGps.cartId, set: { lat: la, lng: ln, at } });
    return send(200, { ok: true });
  }

  // Everything below needs a signed-in passenger
  const user = await currentUser(req);
  if (!user) return fail(401, "Please sign in");

  if (method === "POST" && p === "/api/auth/logout") {
    await db.delete(sessions).where(eq(sessions.token, bearer(req)));
    return send(200, { ok: true });
  }
  if (method === "GET" && p === "/api/me") return send(200, { user: publicUser(user) });
  if (method === "GET" && p === "/api/meta") {
    const demo = IS_PRODUCTION ? null : { cartName: CARTS[0].name, code: CARTS[0].code };
    return send(200, { stops: STOPS, segMin: SEG_MIN, seats: SEATS, fare: FARE, maxLuggage: MAX_LUGGAGE, demo });
  }
  if (method === "GET" && p === "/api/carts") {
    const now = Date.now();
    const live = await liveGps();
    return send(200, { carts: CARTS.map((c) => cartOut(c, live, now)), serverTime: now });
  }
  if (method === "GET" && p === "/api/trips") {
    const stop = Number(url.searchParams.get("stop"));
    if (!Number.isInteger(stop) || stop < 0 || stop >= N) fail(400, "Invalid stop");
    const now = Date.now();
    const trips = CARTS.flatMap((c) => passes(c, stop, 3, now))
      .sort((a, b) => a.arrivalMs - b.arrivalMs)
      .slice(0, 9);
    return send(200, { trips: await withTakenSeats(trips) });
  }

  // Seat booking
  if (method === "POST" && p === "/api/bookings") {
    const { cartId, stop, to, key, seat } = await readBody(req);
    const cart = CARTS.find((c) => c.id === Number(cartId));
    const from = Number(stop), dest = Number(to);
    if (!cart || !Number.isInteger(from) || !Number.isInteger(dest) || from < 0 || dest < 0 || from >= N || dest >= N || from === dest) {
      return fail(400, "Choose two different stops");
    }
    // Re-derive the trip on the server so a client cannot invent trips
    const found = passes(cart, from, 3).find((t) => t.key === key);
    if (!found) return fail(409, "That trip has already left. Pick another");
    const [trip] = await withTakenSeats([found]);
    if (trip.taken.length >= SEATS) fail(409, "This cart is full");
    const [already] = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.userId, user.id), eq(bookings.key, trip.key), eq(bookings.status, "active")))
      .limit(1);
    if (already) fail(409, "You already booked this trip");
    let seatNo = Number(seat);
    if (!seatNo) seatNo = Array.from({ length: SEATS }, (_, i) => i + 1).find((n) => !trip.taken.includes(n)) ?? 0;
    if (!Number.isInteger(seatNo) || seatNo < 1 || seatNo > SEATS || trip.taken.includes(seatNo)) {
      fail(409, "That seat is already taken");
    }
    const balance = await charge(user.id, FARE);
    if (balance === null) return fail(402, `Insufficient balance. Top up at least ₹${FARE}`);
    let booking: typeof bookings.$inferSelect;
    try {
      [booking] = await db
        .insert(bookings)
        .values({
          userId: user.id, key: trip.key, cartId: cart.id, cartName: cart.name, from, to: dest,
          arrivalMs: trip.arrivalMs, seat: seatNo, fare: FARE, status: "active", createdAt: Date.now(),
        })
        .returning();
    } catch (e) {
      await credit(user.id, FARE); // give the fare back; someone else got there first
      if (isUniqueViolation(e)) fail(409, "That seat was just taken. Pick another");
      throw e;
    }
    await addTxn(user.id, "debit", FARE, `Seat ${seatNo} · ${cart.name}`);
    return send(201, { booking, balance });
  }
  if (method === "GET" && p === "/api/bookings") {
    const list = await db.select().from(bookings).where(eq(bookings.userId, user.id)).orderBy(desc(bookings.createdAt));
    return send(200, { bookings: list });
  }
  const cancel = p.match(/^\/api\/bookings\/(\d+)\/cancel$/);
  if (method === "POST" && cancel) {
    const id = Number(cancel[1]);
    const [b] = await db.select().from(bookings).where(and(eq(bookings.id, id), eq(bookings.userId, user.id))).limit(1);
    if (!b) return fail(404, "Booking not found");
    if (b.status !== "active") fail(409, "Already cancelled");
    if (b.arrivalMs < Date.now()) fail(409, "This trip has already departed");
    const [updated] = await db
      .update(bookings)
      .set({ status: "cancelled" })
      .where(and(eq(bookings.id, id), eq(bookings.status, "active")))
      .returning();
    if (!updated) return fail(409, "Already cancelled");
    const balance = await credit(user.id, b.fare);
    await addTxn(user.id, "credit", b.fare, `Refund · Seat ${b.seat} · ${b.cartName}`);
    return send(200, { booking: updated, balance });
  }

  // Ride by cart ID: step 1 checks the cart, step 2 starts the ride with passengers and luggage
  if (method === "GET" && p === "/api/rides/cart") {
    const code = String(url.searchParams.get("code") || "").trim();
    const cart = CARTS.find((c) => c.code === code);
    if (!cart) {
      await rateLimit("boardbad:" + user.id, 5, 10 * 60 * 1000);
      return fail(404, "Invalid cart ID. Check the code on the cart");
    }
    return send(200, { cart: { id: cart.id, name: cart.name }, fare: FARE, balance: user.balance });
  }
  if (method === "POST" && p === "/api/rides/board") {
    const { code, persons, luggage } = await readBody(req);
    const cart = CARTS.find((c) => c.code === String(code || "").trim());
    if (!cart) {
      await rateLimit("boardbad:" + user.id, 5, 10 * 60 * 1000);
      return fail(404, "Invalid cart ID. Check the code on the cart");
    }
    const pax = Number(persons), bags = Number(luggage);
    if (!Number.isInteger(pax) || pax < 1 || pax > SEATS) fail(400, `Passengers must be between 1 and ${SEATS}`);
    if (!Number.isInteger(bags) || bags < 0 || bags > MAX_LUGGAGE) fail(400, `Luggage must be between 0 and ${MAX_LUGGAGE} bags`);
    const balance = await charge(user.id, FARE);
    if (balance === null) return fail(402, `Insufficient balance. Top up at least ₹${FARE} first`);
    const [ride] = await db
      .insert(rides)
      .values({ userId: user.id, cartId: cart.id, cartName: cart.name, fare: FARE, persons: pax, luggage: bags, at: Date.now(), balanceAfter: balance })
      .returning();
    await addTxn(user.id, "debit", FARE, `Ride · ${cart.name} · ${pax} ${pax === 1 ? "person" : "people"}, ${bags} ${bags === 1 ? "bag" : "bags"}`);
    return send(201, { ride, balance });
  }
  if (method === "GET" && p === "/api/rides") {
    const list = await db.select().from(rides).where(eq(rides.userId, user.id)).orderBy(desc(rides.at));
    return send(200, { rides: list });
  }

  // Wallet
  if (method === "GET" && p === "/api/wallet") {
    const list = await db.select().from(txns).where(eq(txns.userId, user.id)).orderBy(desc(txns.at), desc(txns.id)).limit(50);
    return send(200, { balance: user.balance, txns: list });
  }
  if (method === "POST" && p === "/api/wallet/topup-dev") {
    // Test-only credit. Disabled once Razorpay is configured, and when NODE_ENV is production.
    if (RAZORPAY_KEY_ID || IS_PRODUCTION) fail(403, "Use the payment gateway to add money");
    const { amount } = await readBody(req);
    const amt = parseAmount(amount);
    const balance = await credit(user.id, amt);
    await addTxn(user.id, "credit", amt, "Test top-up");
    return send(200, { balance });
  }
  if (method === "POST" && p === "/api/wallet/order") {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) fail(503, "Online payments are not configured");
    const { amount } = await readBody(req);
    const amt = parseAmount(amount);
    const order = await razorpay("POST", "/v1/orders", {
      amount: amt * 100, currency: "INR", receipt: `w${user.id}-${Date.now()}`, notes: { userId: String(user.id) },
    });
    return send(200, { orderId: order.id, amount: order.amount, keyId: RAZORPAY_KEY_ID, name: user.name, email: "" });
  }
  if (method === "POST" && p === "/api/wallet/verify") {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) fail(503, "Online payments are not configured");
    const { orderId, paymentId, signature } = await readBody(req);
    if (typeof orderId !== "string" || typeof paymentId !== "string" || typeof signature !== "string") {
      return fail(400, "Missing payment details");
    }
    const expected = crypto.createHmac("sha256", RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest("hex");
    const valid = signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
    if (!valid) fail(400, "Payment signature mismatch");
    // Reserve the order first so two parallel requests cannot both credit it
    const reserved = await db.insert(paidOrders).values({ orderId, userId: user.id, at: Date.now() }).onConflictDoNothing().returning();
    if (!reserved.length) fail(409, "Payment already credited");
    try {
      const order = await razorpay("GET", `/v1/orders/${encodeURIComponent(orderId)}`);
      if (String(order.notes?.userId) !== String(user.id)) fail(403, "This order does not belong to you");
      if (order.status !== "paid") fail(402, "Payment is not completed yet");
      const rupees = Math.round(order.amount_paid / 100);
      const balance = await credit(user.id, rupees);
      await addTxn(user.id, "credit", rupees, "Razorpay top-up");
      return send(200, { balance });
    } catch (e) {
      await db.delete(paidOrders).where(eq(paidOrders.orderId, orderId));
      throw e;
    }
  }

  // Lost & found
  if (method === "GET" && p === "/api/lost") {
    const items = await db.select().from(lostItems).where(eq(lostItems.userId, user.id)).orderBy(desc(lostItems.createdAt));
    return send(200, { items });
  }
  if (method === "POST" && p === "/api/lost") {
    const { item, stop, details } = await readBody(req);
    if (!String(item || "").trim()) fail(400, "Describe the item");
    const [rec] = await db
      .insert(lostItems)
      .values({
        userId: user.id, item: String(item).trim().slice(0, 80),
        stop: STOPS[Number(stop)]?.name || "Unknown", details: String(details || "").slice(0, 400),
        status: "open", createdAt: Date.now(),
      })
      .returning();
    return send(201, { item: rec });
  }

  return fail(404, "Not found");
}

export default async (req: Request, context: Context) => {
  try {
    return await handle(req, context);
  } catch (err) {
    if (err instanceof HttpError) return send(err.status, { error: err.message });
    console.error(err);
    return send(500, { error: "Server error" });
  }
};

export const config: Config = {
  path: ["/api/*", "/config.js"],
};
