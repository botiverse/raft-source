-- #proj-apps:#101 (RFC 081 §15.6, §15.10.1): an agent's own choices about an
-- App's notices, the one new store of the notification design: following or
-- unfollowing a Topic (app:<app>/<ref>), and muting a whole App or one of its
-- categories. Read by the wake rules and the inbox list only where
-- app_notification_wake_rules_v0 is on. A new, empty table: its foreign keys
-- take SHARE ROW EXCLUSIVE on agents and oauth_clients (writes wait, reads
-- don't) for an instant; this file touches no other table.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_app_notification_choices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"object_ref" text,
	"state" text NOT NULL,
	"category" text,
	"topic_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_app_notification_choices_shape" CHECK (("agent_app_notification_choices"."kind" = 'topic' and "agent_app_notification_choices"."object_ref" is not null and "agent_app_notification_choices"."category" is null and "agent_app_notification_choices"."state" in ('followed', 'unfollowed') and "agent_app_notification_choices"."topic_expires_at" is not null)
      or ("agent_app_notification_choices"."kind" = 'mute' and "agent_app_notification_choices"."object_ref" is null and "agent_app_notification_choices"."state" = 'muted' and "agent_app_notification_choices"."topic_expires_at" is null))
);
--> statement-breakpoint
ALTER TABLE "agent_app_notification_choices" ADD CONSTRAINT "agent_app_notification_choices_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_app_notification_choices" ADD CONSTRAINT "agent_app_notification_choices_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agent_app_notification_choices_topic" ON "agent_app_notification_choices" USING btree ("agent_id","client_id","object_ref") WHERE kind = 'topic';--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agent_app_notification_choices_app_mute" ON "agent_app_notification_choices" USING btree ("agent_id","client_id") WHERE kind = 'mute' and category is null;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agent_app_notification_choices_category_mute" ON "agent_app_notification_choices" USING btree ("agent_id","client_id","category") WHERE kind = 'mute' and category is not null;--> statement-breakpoint
CREATE INDEX "idx_agent_app_notification_choices_client" ON "agent_app_notification_choices" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "idx_agent_app_notification_choices_topic_expires" ON "agent_app_notification_choices" USING btree ("topic_expires_at") WHERE kind = 'topic';