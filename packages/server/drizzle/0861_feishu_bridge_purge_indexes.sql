-- Feishu bridge F2 (design "飞书 bridge MVP" v5, 1.4): the closed-server
-- purge's feishu_bridge step deletes a server's own Feishu registrations
-- (external_app_registrations rows). Each delete checks or cascades through
-- every key that names a registration; these four had no index leading with
-- the key column, so each delete would scan the table
-- (closedServerPurgeClassification.db.test.ts requires the index). The
-- discard receipts' existing index leads with provider, which a lookup by
-- registration alone cannot use.
--
-- Queue number 0861 (#raft-architecture:#44); renumbered with
-- scripts/renumber-migration.sh before merge.
--
-- Sizes: all four tables are small (0851's production figures: one Slack
-- registration, four installs; external_ingress_discard_receipts under
-- 1.1 MB), so a plain CREATE INDEX holds its SHARE lock (blocks writes, not
-- reads) for well under a second. None is in slock_rw_publication. No row is
-- written.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE INDEX "idx_external_app_install_grant_receipt_registration" ON "external_app_install_grant_receipts" USING btree ("registration_id");--> statement-breakpoint
CREATE INDEX "idx_external_app_install_server_grant_registration" ON "external_app_install_server_grants" USING btree ("registration_id");--> statement-breakpoint
CREATE INDEX "idx_external_ingress_discard_registration" ON "external_ingress_discard_receipts" USING btree ("app_registration_id");--> statement-breakpoint
CREATE INDEX "idx_external_oauth_attempt_registration" ON "external_oauth_attempts" USING btree ("registration_id");
