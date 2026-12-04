-- Hand over a Computer (#599 PR B): one row per designation of a new Attached
-- by (services/computerHandoverService.ts). At most one open row per Computer
-- (idx_computer_attacher_handovers_open).
-- Lock budget: the new table is empty; its foreign keys take SHARE ROW
-- EXCLUSIVE on computers and users for a moment. users is a hot table: 2s,
-- so a busy users row fails the deploy step fast instead of queueing writes.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "computer_attacher_handovers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"computer_id" uuid NOT NULL,
	"from_user_id" uuid NOT NULL,
	"to_user_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"canceled_by_user_id" uuid,
	"cancel_reason" text
);
--> statement-breakpoint
ALTER TABLE "computer_attacher_handovers" ADD CONSTRAINT "computer_attacher_handovers_computer_id_computers_id_fk" FOREIGN KEY ("computer_id") REFERENCES "public"."computers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computer_attacher_handovers" ADD CONSTRAINT "computer_attacher_handovers_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computer_attacher_handovers" ADD CONSTRAINT "computer_attacher_handovers_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computer_attacher_handovers" ADD CONSTRAINT "computer_attacher_handovers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "computer_attacher_handovers" ADD CONSTRAINT "computer_attacher_handovers_canceled_by_user_id_users_id_fk" FOREIGN KEY ("canceled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_computer_attacher_handovers_open" ON "computer_attacher_handovers" USING btree ("computer_id") WHERE consumed_at is null and canceled_at is null;--> statement-breakpoint
CREATE INDEX "idx_computer_attacher_handovers_from_user" ON "computer_attacher_handovers" USING btree ("from_user_id");--> statement-breakpoint
CREATE INDEX "idx_computer_attacher_handovers_to_user" ON "computer_attacher_handovers" USING btree ("to_user_id");