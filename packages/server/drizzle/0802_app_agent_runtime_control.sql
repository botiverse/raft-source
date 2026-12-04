-- The `agent_runtime_control` installation group (#proj-apps:#105): an App,
-- through its installation token, starts and stops a Server's existing
-- agents and resets an agent's session, behind app_agent_runtime_control_v0.
--
-- oauth_client_installs.agent_runtime_control_approved_by_user_id: the owner
-- or admin who approved the group on this installation. The calls check that
-- person live (still a member with the capabilities the group uses); null
-- while the group is approved means no person approved it, and the calls are
-- refused. No foreign key: a retired account is no member, which already
-- stops the group, and the column must not hold a lock on `users`.
--
-- agent_operator_events: `app` rows, one per call, with the App's client id,
-- installation id and the approver the call relied on. Audit identifiers with
-- no foreign keys (as integration_audit_events' actor and requester): they
-- outlive the App, its installation and the approver's membership.
-- actor_kind's CHECK is replaced to allow 'app', and a new CHECK keeps the
-- App columns on `app` rows only (and no person as an `app` row's actor).
--
-- Pure metadata. ADD COLUMN of a nullable column without a default is
-- catalog-only. Both CHECKs are added NOT VALID and stay so, as 0799's: every
-- existing row is 'user' or 'system' with the new columns null, which
-- satisfies both, so there is nothing to validate, and every write from now
-- on is checked. Neither table is hot (release-risk HOT_TABLES) nor in the
-- RisingWave publication. Bound the lock wait: give up after 5 s (the deploy
-- retries) rather than queue App reads or the Activity overview behind it.
-- Rollback: the previous release never reads the new columns and writes only
-- 'user'/'system' rows, which the new CHECKs accept; drop them freely.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_client_installs" ADD COLUMN "agent_runtime_control_approved_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD COLUMN "app_client_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD COLUMN "app_installation_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD COLUMN "app_approved_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_operator_events" DROP CONSTRAINT "agent_operator_events_actor_kind_check";--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD CONSTRAINT "agent_operator_events_actor_kind_check" CHECK ("agent_operator_events"."actor_kind" IN ('user', 'system', 'app')) NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_operator_events" ADD CONSTRAINT "agent_operator_events_app_actor_valid" CHECK (("agent_operator_events"."actor_kind" = 'app') = ("agent_operator_events"."app_installation_id" IS NOT NULL)
    AND ("agent_operator_events"."actor_kind" <> 'app' OR "agent_operator_events"."actor_user_id" IS NULL)
    AND ("agent_operator_events"."actor_kind" = 'app' OR ("agent_operator_events"."app_client_id" IS NULL AND "agent_operator_events"."app_approved_by_user_id" IS NULL))) NOT VALID;
