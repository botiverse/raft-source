-- Slack ingress receipts record why they were discarded or isolated
-- (#botiverse-raft-IM-bridge:#93): event type, subtype, the actor kind the
-- payload claims and the decision branch, never body text or identifiers.
-- Additive and nullable: older replicas never name the column and leave it
-- NULL; rows settled before this migration stay NULL.
-- Reverse: ALTER TABLE "slack_verified_ingress_events" DROP COLUMN "outcome_detail";
-- Locks: a nullable column without a default is a catalog-only change; the
-- ACCESS EXCLUSIVE lock is held for an instant. Give up after 2 s rather than
-- queue the ingress worker behind a long transaction.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "slack_verified_ingress_events" ADD COLUMN "outcome_detail" jsonb;
