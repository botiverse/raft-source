-- Where in the page the person was when they wrote an Artifact comment
-- (Porthole 0.18.0 P155, #proj-workspace:#340): `{ page?, hash? }`, the page of
-- the Artifact's files the frame showed and the fragment naming an element of
-- it, kept on a comment and on a review draft (apps/artifacts/schema.ts,
-- shared artifactCommentPlace.ts). Null where none is known; existing rows keep
-- null (no backfill).
--
-- Additive only: a nullable column without a default rewrites no rows.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "app_artifacts"."comment_drafts" ADD COLUMN "place" jsonb;--> statement-breakpoint
ALTER TABLE "app_artifacts"."comments" ADD COLUMN "place" jsonb;