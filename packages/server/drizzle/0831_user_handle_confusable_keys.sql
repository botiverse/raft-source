-- Users half of 0830 (#wg-rbac:#137 rule 2): see 0830_agent_handle_confusable_keys.sql
-- for the design. Split per hot table (HOT_TABLE_LOCKS): this file takes users only.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '10s';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "handle_key_a" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "handle_key_b" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "handle_keys_exempt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_users_handle_key_a" ON "users" USING btree ("handle_key_a") WHERE handle_keys_exempt = false;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_users_handle_key_b" ON "users" USING btree ("handle_key_b") WHERE handle_keys_exempt = false;--> statement-breakpoint
CREATE INDEX "idx_users_handle_key_a_lookup" ON "users" USING btree ("handle_key_a");--> statement-breakpoint
CREATE INDEX "idx_users_handle_key_b_lookup" ON "users" USING btree ("handle_key_b");
