-- The card-button action endpoint last allowed on an installation, kept
-- through a withdraw (#wg-apps-ux:#36, RFC 076 §17). Until now a withdraw set
-- `allowed_action_endpoint` to NULL and lost which endpoint the Server had
-- allowed, so an agent with manageIntegrations could withdraw and then allow
-- an endpoint the App changed meanwhile, as a first allow. From now on an
-- agent's allow of an endpoint other than `last_allowed_action_endpoint` is
-- refused (OWN_SERVER_ACTIONS_PERSON_APPROVAL_REQUIRED): a person allows it.
-- Written with every allow that binds (a first allow on Card buttons,
-- Approve update's re-allow); a withdraw leaves it. It belongs to the row: an
-- uninstall deletes it, a reinstall starts without, as the allow does.
--
-- Additive: one nullable column, no default (no rewrite). The serving and
-- rollback images neither name nor write it. An allow they make meanwhile
-- leaves it as it was: on a row never allowed it stays NULL (an agent's allow
-- after a later withdraw is not refused, as before this release); on a row
-- allowed before it keeps the older endpoint (that allow, once withdrawn,
-- needs a person: refused, never let through).
--
-- Backfill, so the rule holds for allows made before this release too:
-- 1. a row with an allow in place: that endpoint;
-- 2. a row whose allow was withdrawn: the endpoint of the latest allow on it
--    in the integration audit (`app.link_card_actions_allowed`, written by
--    every first allow and Approve update re-allow, with `actionEndpoint` in
--    its metadata), if that allow is not older than the row (an earlier
--    installation's allows went with its uninstall). The allow events are
--    read on idx_integration_audit_event_time (few: card buttons are new).
-- A row with neither stays NULL: never allowed.
-- Locks: the ADD COLUMN takes ACCESS EXCLUSIVE on oauth_client_installs (read
-- by every link card read and OAuth check), held until this migration's
-- transaction commits, so it covers both UPDATEs too. That is fine: they touch
-- only rows with an allow (none in production on 11-27) and the audit read uses
-- idx_integration_audit_event_time (3 ms on the production replica). Wait at
-- most 2 s for the lock (the deploy retries).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_client_installs" ADD COLUMN "last_allowed_action_endpoint" text;--> statement-breakpoint
UPDATE "oauth_client_installs"
SET "last_allowed_action_endpoint" = "allowed_action_endpoint"
WHERE "allowed_action_endpoint" IS NOT NULL;--> statement-breakpoint
UPDATE "oauth_client_installs" AS i
SET "last_allowed_action_endpoint" = latest.endpoint
FROM (
  SELECT DISTINCT ON (e.client_id, e.server_id) e.client_id, e.server_id, e.created_at, e.metadata->>'actionEndpoint' AS endpoint
  FROM "integration_audit_events" AS e
  WHERE e.event_type = 'app.link_card_actions_allowed'
    AND e.metadata->>'actionEndpoint' IS NOT NULL
  ORDER BY e.client_id, e.server_id, e.created_at DESC
) AS latest
WHERE i.client_id = latest.client_id
  AND i.server_id = latest.server_id
  AND i."allowed_action_endpoint" IS NULL
  AND latest.created_at >= i.created_at;
