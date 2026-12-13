-- Audit records' keys to servers become ON DELETE RESTRICT (#proj-deploy:#79,
-- Warden; the follow-up named in audit_tables_insert_only). The runtime can
-- no longer erase or blank a server's audit records by deleting the server:
-- the cascade or SET NULL ran as the owner and went around insert-only.
-- servers rows are never hard-deleted (closing soft-deletes; the closed-server
-- purge keeps the row as a tombstone, closedServerPurgeClassification.ts), so
-- nothing in production deletes a server these keys now refuse.
-- agent_config_change_events and agent_operator_events rows of a purged
-- server still go: the purge deletes them itself (purge_closed_server_*).
--
-- Step 1 of 4, one hot parent per file (migrationHotTableLocks): dropping a
-- foreign key takes ACCESS EXCLUSIVE on servers for an instant. Each key is
-- re-added NOT VALID under the same name, so nothing is scanned here; the
-- last step validates. Rollback: the previous image never deletes a server.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "server_member_role_audit_events" DROP CONSTRAINT "server_member_role_audit_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "server_member_role_audit_events" ADD CONSTRAINT "server_member_role_audit_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "server_membership_agreement_audit" DROP CONSTRAINT "server_membership_agreement_audit_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "server_membership_agreement_audit" ADD CONSTRAINT "server_membership_agreement_audit_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "server_lab_audit_events" DROP CONSTRAINT "server_lab_audit_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "server_lab_audit_events" ADD CONSTRAINT "server_lab_audit_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "integration_audit_events" DROP CONSTRAINT "integration_audit_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "integration_audit_events" ADD CONSTRAINT "integration_audit_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_config_change_events" DROP CONSTRAINT "agent_config_change_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "agent_config_change_events" ADD CONSTRAINT "agent_config_change_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_operator_events" DROP CONSTRAINT "agent_operator_events_server_id_servers_id_fk";--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD CONSTRAINT "agent_operator_events_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE restrict ON UPDATE no action NOT VALID;
