import { sql } from "drizzle-orm";
import { bigint, index, integer, pgTable, real, serial, text, uniqueIndex } from "drizzle-orm/pg-core";

const ms = (name: string) => bigint(name, { mode: "number" });

export const users = pgTable("users", {
  id: serial().primaryKey(),
  name: text().notNull(),
  username: text().notNull().unique(),
  passwordSalt: text("password_salt").notNull(),
  passwordHash: text("password_hash").notNull(),
  balance: integer().notNull().default(0),
  createdAt: ms("created_at").notNull(),
});

export const sessions = pgTable("sessions", {
  token: text().primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: ms("created_at").notNull(),
});

export const bookings = pgTable(
  "bookings",
  {
    id: serial().primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    key: text().notNull(),
    cartId: integer("cart_id").notNull(),
    cartName: text("cart_name").notNull(),
    from: integer("from_stop").notNull(),
    to: integer("to_stop").notNull(),
    arrivalMs: ms("arrival_ms").notNull(),
    seat: integer().notNull(),
    fare: integer().notNull(),
    status: text().notNull().default("active"),
    createdAt: ms("created_at").notNull(),
  },
  (t) => [
    // One active booking per seat per trip, and one active booking per passenger per trip.
    uniqueIndex("bookings_active_seat_idx").on(t.key, t.seat).where(sql`${t.status} = 'active'`),
    uniqueIndex("bookings_active_user_idx").on(t.key, t.userId).where(sql`${t.status} = 'active'`),
    index("bookings_user_idx").on(t.userId),
  ],
);

export const rides = pgTable(
  "rides",
  {
    id: serial().primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    cartId: integer("cart_id").notNull(),
    cartName: text("cart_name").notNull(),
    fare: integer().notNull(),
    persons: integer().notNull(),
    luggage: integer().notNull(),
    at: ms("at").notNull(),
    balanceAfter: integer("balance_after").notNull(),
  },
  (t) => [index("rides_user_idx").on(t.userId)],
);

export const txns = pgTable(
  "txns",
  {
    id: serial().primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    type: text().notNull(),
    amount: integer().notNull(),
    note: text().notNull(),
    at: ms("at").notNull(),
  },
  (t) => [index("txns_user_idx").on(t.userId)],
);

export const lostItems = pgTable(
  "lost_items",
  {
    id: serial().primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    item: text().notNull(),
    stop: text().notNull(),
    details: text().notNull().default(""),
    status: text().notNull().default("open"),
    createdAt: ms("created_at").notNull(),
  },
  (t) => [index("lost_items_user_idx").on(t.userId)],
);

export const paidOrders = pgTable("paid_orders", {
  orderId: text("order_id").primaryKey(),
  userId: integer("user_id").notNull(),
  at: ms("at").notNull(),
});

// Latest position reported by a driver's phone, per cart.
export const cartGps = pgTable("cart_gps", {
  cartId: integer("cart_id").primaryKey(),
  lat: real().notNull(),
  lng: real().notNull(),
  at: ms("at").notNull(),
});

// Fixed-window counters for login/registration throttling.
export const rateLimits = pgTable("rate_limits", {
  key: text().primaryKey(),
  count: integer().notNull(),
  resetAt: ms("reset_at").notNull(),
});
