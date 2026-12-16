-- RBAC #73: parallel generation. One object per execution step.
-- No serving switch or old-object drop in this build.
-- Production: reviewed DDL window, fresh capacity/watch baseline, clean checkout.
-- Before next object: rw_ddl_progress empty, this object catalog-visible,
-- direct dependencies bind, receipt records artifact SHA and Git commit.
--
-- #raft-architecture:#76: the lookup index of rw_followed_threads_v6 (29),
-- the same columns as 074's idx_rw_followed_threads_v5_lookup.
SET BACKGROUND_DDL = true;
SET STREAMING_PARALLELISM = 1;
SET backfill_rate_limit = 1000;

CREATE INDEX idx_rw_followed_threads_v6_lookup ON rw_followed_threads_v6(server_id, user_id, thread_channel_id);
