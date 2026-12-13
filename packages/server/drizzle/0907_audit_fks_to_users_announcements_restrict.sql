-- Audit records' keys to users and announcements become ON DELETE RESTRICT
-- (#proj-deploy:#79; step 1, audit_fks_to_servers_restrict, says why).
-- users rows are never hard-deleted (account deletion retires and scrubs
-- them, accountDeletion/tableClassification.ts); announcements are archived,
-- never deleted (feature_flag_admin_operator has no DELETE on them). Before,
-- deleting the person blanked who acted (SET NULL), and deleting the
-- announcement erased its history (CASCADE).
--
-- Step 3 of 4: users is the one hot parent here (announcements is not), its
-- ACCESS EXCLUSIVE for an instant. Re-added NOT VALID under the same name;
-- the last step validates.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "announcement_audit_events" DROP CONSTRAINT "announcement_audit_events_actor_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "announcement_audit_events" ADD CONSTRAINT "announcement_audit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_operator_events" DROP CONSTRAINT "agent_operator_events_actor_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD CONSTRAINT "agent_operator_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "announcement_audit_events" DROP CONSTRAINT "announcement_audit_events_announcement_id_announcements_id_fk";--> statement-breakpoint
ALTER TABLE "announcement_audit_events" ADD CONSTRAINT "announcement_audit_events_announcement_id_announcements_id_fk" FOREIGN KEY ("announcement_id") REFERENCES "public"."announcements"("id") ON DELETE restrict ON UPDATE no action NOT VALID;
