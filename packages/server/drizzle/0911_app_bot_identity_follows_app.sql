-- migration: transaction_timeout=5s
-- An App bot's identity follows its App (#proj-apps:#160; RFC 084 §4 as
-- amended): its display name is the App's name and its handle derives from
-- the App's current client id, on every Server it lives on.
--
-- - marketplace_review_outbox gains the kind `app_bot_identity_changed`: the
--   App's name or client id changed; the server's delivery brings its bots to
--   them (services/appBotIdentitySync.ts) and tells clients after its commit.
-- - The trigger oauth_clients_app_bot_identity_changed writes that row, in the
--   writer's transaction, whenever an App that has a live bot changes either
--   column, so no writer can forget it: the web and agent edits, the prompt
--   text review (Raft's route and App Admin's
--   app_admin_decide_prompt_text_review) and the client id change
--   (oauth_client_change_key, called by renameOAuthClientKey and by App
--   Admin's app_admin_change_client_key). cause: `app.client_key_changed` or
--   `app.name_changed`; server_id: the App's home.
-- - agent_handle_aliases: an agent's earlier handles on its server. The handle
--   a bot leaves still reaches it where no live agent and no member person
--   holds the name, and no new agent there may take it
--   (services/agentHandleAliases.ts). No foreign keys (agents and servers are
--   hot tables): every read joins the live agent.
--
-- Locks: the new table and function take none on existing tables; the
-- outbox's check is replaced (ACCESS EXCLUSIVE on that small table for the
-- instant, a scan of its rows); the trigger takes SHARE ROW EXCLUSIVE on
-- oauth_clients for the instant. Nothing to backfill here: the catch-up for
-- bots created before is an ops script (docs/operations/app-bot-identity-catch-up.md).
-- Rollback: the previous release leaves rows of the new kind undelivered
-- (it skips kinds it doesn't know) and never reads the new table.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "agent_handle_aliases" (
	"server_id" uuid NOT NULL,
	"handle" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_handle_aliases_server_id_handle_pk" PRIMARY KEY("server_id","handle")
);
--> statement-breakpoint
CREATE INDEX "idx_agent_handle_aliases_agent" ON "agent_handle_aliases" USING btree ("agent_id");--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" DROP CONSTRAINT "marketplace_review_outbox_kind_valid";--> statement-breakpoint
ALTER TABLE "marketplace_review_outbox" ADD CONSTRAINT "marketplace_review_outbox_kind_valid" CHECK ("marketplace_review_outbox"."kind" IN ('app_bot_removed', 'permission_updates_changed', 'old_home_uninstall', 'release_note_decided', 'app_bot_identity_changed'));--> statement-breakpoint
CREATE FUNCTION public.oauth_clients_app_bot_identity_changed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $oauth_clients_app_bot_identity_changed$
BEGIN
  -- Only an App with a live bot: the delivery would find nothing to change.
  IF EXISTS (
    SELECT 1
      FROM public.oauth_client_installs i
      JOIN public.agents a ON a.managed_by_app_install_id = i.id
     WHERE i.client_id = NEW.id AND a.deleted_at IS NULL
  ) THEN
    INSERT INTO public.marketplace_review_outbox (client_id, kind, server_id, cause)
    VALUES (
      NEW.id, 'app_bot_identity_changed', NEW.server_id,
      CASE WHEN OLD.client_id IS DISTINCT FROM NEW.client_id THEN 'app.client_key_changed' ELSE 'app.name_changed' END
    );
  END IF;
  RETURN NULL;
END
$oauth_clients_app_bot_identity_changed$;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON FUNCTION public.oauth_clients_app_bot_identity_changed() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER oauth_clients_app_bot_identity_changed
AFTER UPDATE OF name, client_id ON public.oauth_clients
FOR EACH ROW
WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.client_id IS DISTINCT FROM NEW.client_id)
EXECUTE FUNCTION public.oauth_clients_app_bot_identity_changed();
