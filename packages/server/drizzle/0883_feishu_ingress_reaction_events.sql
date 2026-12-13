-- Feishu reactions in Raft (#botiverse-raft-IM-bridge:#81 ③): the Feishu callback inbox also stores
-- im.message.reaction.created_v1 and im.message.reaction.deleted_v1. Like the lifecycle events they carry no
-- provider_message_id (the reacted-to message id stays in the sealed event; the column is the received message's
-- own identity), and like every row a chat_id (the chat of the message the reaction is on). Only the event type
-- list is wider; every existing row still passes.
--
-- Rollout: the previous binary never writes the new types (it discards those callbacks as unsupported).
-- Locks: feishu_ingress_events (the callback inbox, pruned by retention) is held ACCESS EXCLUSIVE for one scan
-- while the CHECK is checked. 2 s lock wait, so a busy inbox fails the migration fast (to retry) rather than
-- queueing callbacks behind it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "feishu_ingress_events" DROP CONSTRAINT "feishu_ingress_event_coordinates";--> statement-breakpoint
ALTER TABLE "feishu_ingress_events" ADD CONSTRAINT "feishu_ingress_event_coordinates" CHECK (
    length(btrim("feishu_ingress_events"."event_id")) BETWEEN 1 AND 512
    AND "feishu_ingress_events"."event_type" IN ('im.message.receive_v1', 'im.chat.member.bot.added_v1', 'im.chat.member.bot.deleted_v1', 'im.chat.disbanded_v1',
      'im.message.reaction.created_v1', 'im.message.reaction.deleted_v1')
    AND (("feishu_ingress_events"."event_type" = 'im.message.receive_v1' AND "feishu_ingress_events"."provider_message_id" IS NOT NULL
        AND length(btrim("feishu_ingress_events"."provider_message_id")) BETWEEN 1 AND 512)
      OR ("feishu_ingress_events"."event_type" <> 'im.message.receive_v1' AND "feishu_ingress_events"."provider_message_id" IS NULL AND "feishu_ingress_events"."provider_root_id" IS NULL))
    AND ("feishu_ingress_events"."provider_root_id" IS NULL OR length(btrim("feishu_ingress_events"."provider_root_id")) BETWEEN 1 AND 512)
    AND length(btrim("feishu_ingress_events"."chat_id")) BETWEEN 1 AND 160
    AND "feishu_ingress_events"."position" BETWEEN 1 AND 9007199254740991
    AND "feishu_ingress_events"."connection_epoch" > 0 AND "feishu_ingress_events"."binding_epoch" > 0
    AND "feishu_ingress_events"."raw_digest" ~ '^[0-9a-f]{64}$'
    AND "feishu_ingress_events"."attempt_count" >= 0
    AND "feishu_ingress_events"."lease_generation" BETWEEN 0 AND 9007199254740991
    AND ("feishu_ingress_events"."outcome_reason" IS NULL OR "feishu_ingress_events"."outcome_reason" ~ '^[a-z][a-z0-9_]{0,159}$'));