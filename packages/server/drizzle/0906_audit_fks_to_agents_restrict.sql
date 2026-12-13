-- Audit records' keys to agents become ON DELETE RESTRICT (#proj-deploy:#79;
-- step 1, audit_fks_to_servers_restrict, says why). agents rows are never
-- hard-deleted: deleting an agent soft-deletes it (agentService.ts deleteAgent)
-- and the closed-server purge keeps them as tombstones. Before, deleting an
-- agent erased its config and operator records (CASCADE) and blanked the
-- announcement records it wrote (SET NULL).
--
-- Step 2 of 4, one hot parent per file: dropping a foreign key takes ACCESS
-- EXCLUSIVE on agents for an instant. Re-added NOT VALID under the same name;
-- the last step validates.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "agent_config_change_events" DROP CONSTRAINT "agent_config_change_events_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "agent_config_change_events" ADD CONSTRAINT "agent_config_change_events_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_operator_events" DROP CONSTRAINT "agent_operator_events_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD CONSTRAINT "agent_operator_events_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "announcement_audit_events" DROP CONSTRAINT "announcement_audit_events_actor_agent_id_agents_id_fk";--> statement-breakpoint
ALTER TABLE "announcement_audit_events" ADD CONSTRAINT "announcement_audit_events_actor_agent_id_agents_id_fk" FOREIGN KEY ("actor_agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action NOT VALID;
