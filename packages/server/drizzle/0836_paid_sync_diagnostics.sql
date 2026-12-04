CREATE TABLE "paid_lifecycle_sync_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"journey_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"kind" text NOT NULL,
	"reason" text,
	"expected_count" integer,
	"synced_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "first_pending_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_dirty_reason" text;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_attempt_revision" integer;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_success_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_synced_revision" integer;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_expected_count" integer;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_synced_count" integer;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_journeys" ADD COLUMN "last_error_category" text;--> statement-breakpoint
ALTER TABLE "paid_lifecycle_sync_events" ADD CONSTRAINT "paid_lifecycle_sync_events_journey_id_paid_lifecycle_journeys_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."paid_lifecycle_journeys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_paid_lifecycle_sync_events_journey_time" ON "paid_lifecycle_sync_events" USING btree ("journey_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_paid_lifecycle_sync_events_time" ON "paid_lifecycle_sync_events" USING btree ("created_at");
--> statement-breakpoint
-- Existing dirty rows keep a NULL first_pending_at: migration time cannot
-- reconstruct when their uninterrupted pending period began.
CREATE FUNCTION paid_lifecycle_sync_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.needs_sync THEN NEW.first_pending_at=now(); END IF;
   NEW.last_dirty_reason='enrollment';
 ELSIF NEW.revision IS DISTINCT FROM OLD.revision OR (NEW.needs_sync AND NOT OLD.needs_sync) THEN
   IF NOT OLD.needs_sync THEN NEW.first_pending_at=now(); END IF;
   NEW.last_dirty_reason=COALESCE(NULLIF(current_setting('raft.paid_dirty_reason', true), ''), 'unclassified');
   IF NEW.last_dirty_reason NOT IN ('users:update','servers:update','servers:delete','server_members:insert','server_members:update','server_members:delete','subscriptions:insert','subscriptions:update','subscriptions:delete','appsumo_license_bindings:insert','appsumo_license_bindings:update','appsumo_license_bindings:delete','appsumo_licenses:insert','appsumo_licenses:update','appsumo_licenses:delete') THEN NEW.last_dirty_reason='unclassified'; END IF;
 END IF;
 IF NOT NEW.needs_sync THEN NEW.first_pending_at=NULL; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER paid_lifecycle_sync_metadata BEFORE INSERT OR UPDATE ON paid_lifecycle_journeys
 FOR EACH ROW EXECUTE FUNCTION paid_lifecycle_sync_metadata();
--> statement-breakpoint
CREATE FUNCTION paid_lifecycle_sync_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event_kind text; event_reason text; event_revision integer;
BEGIN
 event_revision=NEW.revision;
 IF TG_OP='INSERT' THEN event_kind='pending_started'; event_reason=NEW.last_dirty_reason;
 ELSIF NEW.revision IS DISTINCT FROM OLD.revision OR (NEW.needs_sync AND NOT OLD.needs_sync) THEN
   event_kind=CASE WHEN NOT OLD.needs_sync AND NEW.needs_sync THEN 'pending_started' ELSE 'dirty' END; event_reason=NEW.last_dirty_reason;
 ELSIF NEW.last_attempt_at IS DISTINCT FROM OLD.last_attempt_at THEN
   event_kind='attempt'; event_revision=NEW.last_attempt_revision;
 ELSIF NEW.last_success_at IS DISTINCT FROM OLD.last_success_at THEN
   event_kind='success'; event_revision=NEW.last_synced_revision;
 ELSIF NEW.last_error_category IS NOT NULL AND NEW.last_error_category IS DISTINCT FROM OLD.last_error_category THEN
   event_kind='stopped'; event_reason=NEW.last_error_category; event_revision=NEW.last_attempt_revision;
 END IF;
 IF event_kind IS NOT NULL THEN
   INSERT INTO paid_lifecycle_sync_events(journey_id,revision,kind,reason,expected_count,synced_count)
   VALUES(NEW.id,COALESCE(event_revision,NEW.revision),event_kind,event_reason,
     CASE WHEN event_kind IN ('success','stopped') THEN NEW.last_expected_count ELSE NULL END,
     CASE WHEN event_kind='success' THEN NEW.last_synced_count ELSE NULL END);
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER paid_lifecycle_sync_audit AFTER INSERT OR UPDATE ON paid_lifecycle_journeys
 FOR EACH ROW EXECUTE FUNCTION paid_lifecycle_sync_audit();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paid_lifecycle_business_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous_reason text;
BEGIN
 -- Member preferences/setup progress do not alter paid ownership. Do not
 -- generate pending work and history for these unrelated high-volume updates.
 IF TG_TABLE_NAME='server_members' THEN
   IF TG_OP='UPDATE' AND OLD.role != 'owner' AND NEW.role != 'owner' THEN RETURN NEW; END IF;
   IF TG_OP='UPDATE' AND (NEW.server_id,NEW.user_id,NEW.role) IS NOT DISTINCT FROM (OLD.server_id,OLD.user_id,OLD.role) THEN RETURN NEW; END IF;
   IF TG_OP='INSERT' AND NEW.role != 'owner' THEN RETURN NEW; END IF;
   IF TG_OP='DELETE' AND OLD.role != 'owner' THEN RETURN OLD; END IF;
 ELSIF TG_TABLE_NAME='users' AND TG_OP='UPDATE' THEN
   IF NEW.email IS NOT DISTINCT FROM OLD.email THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='subscriptions' AND TG_OP='UPDATE' THEN
   IF (NEW.server_id,NEW.created_by_user_id,NEW.status,NEW.current_period_end) IS NOT DISTINCT FROM (OLD.server_id,OLD.created_by_user_id,OLD.status,OLD.current_period_end) THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='servers' AND TG_OP='UPDATE' THEN
   IF (NEW.plan,NEW.deleted_at) IS NOT DISTINCT FROM (OLD.plan,OLD.deleted_at) THEN RETURN NEW; END IF;
 END IF;
 previous_reason=current_setting('raft.paid_dirty_reason',true);
 PERFORM set_config('raft.paid_dirty_reason',TG_TABLE_NAME||':'||lower(TG_OP),true);
 IF TG_TABLE_NAME='users' THEN
   UPDATE paid_lifecycle_journeys SET needs_sync=true,revision=revision+1,updated_at=now() WHERE user_id=NEW.id;
 ELSIF TG_TABLE_NAME='servers' THEN
   PERFORM paid_lifecycle_dirty_server(OLD.id);
 ELSE
   IF TG_OP != 'INSERT' THEN PERFORM paid_lifecycle_dirty_server(OLD.server_id); END IF;
   IF TG_OP != 'DELETE' THEN PERFORM paid_lifecycle_dirty_server(NEW.server_id); END IF;
   IF TG_TABLE_NAME='server_members' THEN
     IF TG_OP != 'INSERT' THEN
       UPDATE paid_lifecycle_journeys SET needs_sync=true,revision=revision+1,updated_at=now() WHERE user_id=OLD.user_id;
     END IF;
     IF TG_OP != 'DELETE' THEN
       UPDATE paid_lifecycle_journeys SET needs_sync=true,revision=revision+1,updated_at=now() WHERE user_id=NEW.user_id;
     END IF;
   ELSIF TG_TABLE_NAME='subscriptions' THEN
     IF TG_OP != 'INSERT' THEN
       UPDATE paid_lifecycle_journeys SET needs_sync=true,revision=revision+1,updated_at=now() WHERE user_id=OLD.created_by_user_id;
     END IF;
   END IF;
 END IF;
 PERFORM set_config('raft.paid_dirty_reason',COALESCE(previous_reason,''),true);
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paid_lifecycle_appsumo_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; previous_reason text;
BEGIN
 -- The campaign excludes active, verified grants, regardless of tier or
 -- verification timestamp. Reconciliation leases/attempts are not changes to
 -- eligibility. Binding bookkeeping is likewise irrelevant to that relation.
 IF TG_OP='UPDATE' THEN
   IF TG_TABLE_NAME='appsumo_license_bindings' THEN
     IF (NEW.server_id,NEW.product_id,NEW.current_license_key) IS NOT DISTINCT FROM
        (OLD.server_id,OLD.product_id,OLD.current_license_key) THEN RETURN NEW; END IF;
   ELSE
     IF (NEW.product_id,NEW.license_key,NEW.status='active' AND NEW.verified_at IS NOT NULL) IS NOT DISTINCT FROM
        (OLD.product_id,OLD.license_key,OLD.status='active' AND OLD.verified_at IS NOT NULL) THEN RETURN NEW; END IF;
   END IF;
 END IF;
 previous_reason=current_setting('raft.paid_dirty_reason',true);
 PERFORM set_config('raft.paid_dirty_reason',TG_TABLE_NAME||':'||lower(TG_OP),true);
 IF TG_TABLE_NAME='appsumo_license_bindings' THEN
   IF TG_OP != 'INSERT' THEN PERFORM paid_lifecycle_dirty_server(OLD.server_id); END IF;
   IF TG_OP != 'DELETE' THEN PERFORM paid_lifecycle_dirty_server(NEW.server_id); END IF;
 ELSE
   FOR target IN SELECT server_id FROM appsumo_license_bindings
     WHERE (TG_OP != 'INSERT' AND product_id=OLD.product_id AND current_license_key=OLD.license_key)
        OR (TG_OP != 'DELETE' AND product_id=NEW.product_id AND current_license_key=NEW.license_key)
   LOOP
     PERFORM paid_lifecycle_dirty_server(target);
   END LOOP;
 END IF;
 PERFORM set_config('raft.paid_dirty_reason',COALESCE(previous_reason,''),true);
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
--> statement-breakpoint
