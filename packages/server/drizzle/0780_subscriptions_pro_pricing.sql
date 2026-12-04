-- $20/person pricing (task #proj-commercial:#35): which Pro pricing the Stripe
-- Price on a subscription is. The Stripe projection writes it from the Price
-- id; capacity and price read it, so a subscription moves to the new rules the
-- moment the cutover script moves it to the new Price (Tenny, #35). Every
-- existing row is on the old Price, so the constant default is exact.
-- The table stores no Price id (only the item id), so the pricing needs its
-- own column. A constant default is a metadata-only add on PG 11+, no backfill.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pro_pricing" text DEFAULT 'seat_v1' NOT NULL;
