CREATE TABLE "bookings" (
	"id" serial PRIMARY KEY,
	"user_id" integer NOT NULL,
	"key" text NOT NULL,
	"cart_id" integer NOT NULL,
	"cart_name" text NOT NULL,
	"from_stop" integer NOT NULL,
	"to_stop" integer NOT NULL,
	"arrival_ms" bigint NOT NULL,
	"seat" integer NOT NULL,
	"fare" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cart_gps" (
	"cart_id" integer PRIMARY KEY,
	"lat" real NOT NULL,
	"lng" real NOT NULL,
	"at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lost_items" (
	"id" serial PRIMARY KEY,
	"user_id" integer NOT NULL,
	"item" text NOT NULL,
	"stop" text NOT NULL,
	"details" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paid_orders" (
	"order_id" text PRIMARY KEY,
	"user_id" integer NOT NULL,
	"at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key" text PRIMARY KEY,
	"count" integer NOT NULL,
	"reset_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rides" (
	"id" serial PRIMARY KEY,
	"user_id" integer NOT NULL,
	"cart_id" integer NOT NULL,
	"cart_name" text NOT NULL,
	"fare" integer NOT NULL,
	"persons" integer NOT NULL,
	"luggage" integer NOT NULL,
	"at" bigint NOT NULL,
	"balance_after" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"token" text PRIMARY KEY,
	"user_id" integer NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "txns" (
	"id" serial PRIMARY KEY,
	"user_id" integer NOT NULL,
	"type" text NOT NULL,
	"amount" integer NOT NULL,
	"note" text NOT NULL,
	"at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY,
	"name" text NOT NULL,
	"username" text NOT NULL UNIQUE,
	"password_salt" text NOT NULL,
	"password_hash" text NOT NULL,
	"balance" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_active_seat_idx" ON "bookings" ("key","seat") WHERE "status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_active_user_idx" ON "bookings" ("key","user_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "bookings_user_idx" ON "bookings" ("user_id");--> statement-breakpoint
CREATE INDEX "lost_items_user_idx" ON "lost_items" ("user_id");--> statement-breakpoint
CREATE INDEX "rides_user_idx" ON "rides" ("user_id");--> statement-breakpoint
CREATE INDEX "txns_user_idx" ON "txns" ("user_id");--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "lost_items" ADD CONSTRAINT "lost_items_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "rides" ADD CONSTRAINT "rides_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "txns" ADD CONSTRAINT "txns_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;