-- schema-snapshot: unchanged (VALIDATE CONSTRAINT only)
-- Step 4 of 4 (#proj-deploy:#79): validate the twelve audit keys the three
-- previous migrations re-added NOT VALID as ON DELETE RESTRICT. VALIDATE
-- takes SHARE UPDATE EXCLUSIVE on the audit table and ROW SHARE on the
-- parent, so writes go on while it scans. Every row already names an existing
-- parent (the old keys held), and the largest table has about 36k rows on
-- staging (agent_operator_events).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "server_member_role_audit_events" VALIDATE CONSTRAINT "server_member_role_audit_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "server_membership_agreement_audit" VALIDATE CONSTRAINT "server_membership_agreement_audit_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "server_lab_audit_events" VALIDATE CONSTRAINT "server_lab_audit_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "integration_audit_events" VALIDATE CONSTRAINT "integration_audit_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "agent_config_change_events" VALIDATE CONSTRAINT "agent_config_change_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "agent_operator_events" VALIDATE CONSTRAINT "agent_operator_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "agent_config_change_events" VALIDATE CONSTRAINT "agent_config_change_events_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "agent_operator_events" VALIDATE CONSTRAINT "agent_operator_events_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "announcement_audit_events" VALIDATE CONSTRAINT "announcement_audit_events_actor_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "announcement_audit_events" VALIDATE CONSTRAINT "announcement_audit_events_actor_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "agent_operator_events" VALIDATE CONSTRAINT "agent_operator_events_actor_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "announcement_audit_events" VALIDATE CONSTRAINT "announcement_audit_events_announcement_id_announcements_id_fk";
