-- A person's places on each server (task #415, step 1): the rail / tab bar
-- list (Tasks, Artifacts, Members, Computers, Apps, the assistant, installed
-- Apps), picked and ordered by the person, per server. Read and written
-- through GET/PATCH /api/servers/:id/sidebar-order (`places`, `placesVersion`).
--
-- rail_places: the keys, in order; NULL = never saved on this server, read
-- (not written) as the account's rail order, users.rail_tab_order, without
-- chat/activity/search. No backfill. users.rail_tab_order stays as it is
-- until every client reads the per-server list.
-- rail_places_version: bumped on every write; a write names the version it
-- read (409 otherwise), like sidebar_sections_version.
--
-- The sidebar order's change_log trigger (0455) learns the two columns, so
-- GET /api/sync/changes sends the sidebar_order row again when they change.
-- Same WHEN as 0455 plus the two lines; same function.
--
-- Locks: ACCESS EXCLUSIVE on server_members (a hot table) for catalog changes
-- only: a nullable column and a constant default (no rewrite) and the
-- trigger. Wait at most 2 s (the deploy retries); nothing else in this file.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "server_members" ADD COLUMN "rail_places" json;--> statement-breakpoint
ALTER TABLE "server_members" ADD COLUMN "rail_places_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP TRIGGER IF EXISTS change_log_server_members_sidebar ON public.server_members;--> statement-breakpoint
CREATE TRIGGER change_log_server_members_sidebar AFTER UPDATE ON public.server_members
  FOR EACH ROW WHEN (
    OLD.pinned_refs::text IS DISTINCT FROM NEW.pinned_refs::text
    OR OLD.pinned_channel_ids::text IS DISTINCT FROM NEW.pinned_channel_ids::text
    OR OLD.pinned_agent_ids::text IS DISTINCT FROM NEW.pinned_agent_ids::text
    OR OLD.pinned_order::text IS DISTINCT FROM NEW.pinned_order::text
    OR OLD.pinned_version IS DISTINCT FROM NEW.pinned_version
    OR OLD.hidden_dm_ids::text IS DISTINCT FROM NEW.hidden_dm_ids::text
    OR OLD.channel_panel_tab_order::text IS DISTINCT FROM NEW.channel_panel_tab_order::text
    OR OLD.agent_panel_tab_order::text IS DISTINCT FROM NEW.agent_panel_tab_order::text
    OR OLD.channel_side_layout IS DISTINCT FROM NEW.channel_side_layout
    OR OLD.sidebar_channel_order::text IS DISTINCT FROM NEW.sidebar_channel_order::text
    OR OLD.sidebar_agent_order::text IS DISTINCT FROM NEW.sidebar_agent_order::text
    OR OLD.sidebar_dm_order::text IS DISTINCT FROM NEW.sidebar_dm_order::text
    OR OLD.sidebar_channel_sort_mode IS DISTINCT FROM NEW.sidebar_channel_sort_mode
    OR OLD.sidebar_joint_channel_sort_mode IS DISTINCT FROM NEW.sidebar_joint_channel_sort_mode
    OR OLD.sidebar_dm_sort_mode IS DISTINCT FROM NEW.sidebar_dm_sort_mode
    OR OLD.sidebar_pinned_sort_mode IS DISTINCT FROM NEW.sidebar_pinned_sort_mode
    OR OLD.sidebar_custom_sections::text IS DISTINCT FROM NEW.sidebar_custom_sections::text
    OR OLD.sidebar_section_order::text IS DISTINCT FROM NEW.sidebar_section_order::text
    OR OLD.sidebar_section_placements::text IS DISTINCT FROM NEW.sidebar_section_placements::text
    OR OLD.sidebar_sections_version IS DISTINCT FROM NEW.sidebar_sections_version
    OR OLD.rail_places::text IS DISTINCT FROM NEW.rail_places::text
    OR OLD.rail_places_version IS DISTINCT FROM NEW.rail_places_version)
  EXECUTE FUNCTION public.change_log_sidebar_order_fn();
