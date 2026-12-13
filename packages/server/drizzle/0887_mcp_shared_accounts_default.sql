-- MCP account model, round 2 (#wg-apps-ux:#61, cindyz 12-04: an App may have several shared accounts),
-- additive. Read only behind the Server flag `mcp_account_model` (off everywhere).
--
-- - managed_mcp_app_accounts.is_default: the App's default shared account (every Agent uses it unless
--   an admin excluded it). At most one per App (partial unique index); an App may have none. Every
--   existing shared row is its App's only one, so it becomes the default. The one-shared-account
--   index goes; the order (add, backfill, new index, drop old) keeps a uniqueness rule in place at
--   every point of this transaction (Tenny 7e3ad05e).
-- - managed_mcp_shared_account_agents: the Agents named on a shared account that is not the default;
--   only they use it. PK (App, Agent): an Agent is named on at most one shared account per App. Rows
--   reference the account row (not its Connection), so the sign-in swap (#proj-apps:#143) keeps them.
--   Deleting the account, the App, the Agent or the Server deletes them. Guard trigger: a non-default
--   shared account of the same App and Server, and the Agent on that Server. The accounts guard
--   refuses making an account the default while Agents are named on it.
-- - managed_mcp_legacy_shared_pins is no longer read or written (drop: #proj-apps:#142).
--
-- Neither table is in slock_rw_publication (puballtables = false; no ALTER PUBLICATION names them).
-- Rollout: the previous binary reads managed_mcp_app_accounts with kind = 'shared' only while the flag
-- is on (it is off everywhere), and ignores the new table and column.
-- Locks: managed_mcp_app_accounts is small (empty on production: no backfill has run); ACCESS
-- EXCLUSIVE for one scan. The new table's keys to managed_mcp_servers / managed_mcp_app_accounts come
-- first, servers / agents / users (hot) last: SHARE ROW EXCLUSIVE each. 2 s lock wait, then the
-- deploy retries.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD COLUMN "is_default" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
UPDATE "managed_mcp_app_accounts" SET "is_default" = true WHERE "kind" = 'shared';
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD CONSTRAINT "managed_mcp_app_accounts_default_shared" CHECK (NOT "managed_mcp_app_accounts"."is_default" OR "managed_mcp_app_accounts"."kind" = 'shared');
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_managed_mcp_app_accounts_default" ON "managed_mcp_app_accounts" USING btree ("mcp_server_id") WHERE "managed_mcp_app_accounts"."is_default";
--> statement-breakpoint
DROP INDEX "idx_managed_mcp_app_accounts_shared";
--> statement-breakpoint
CREATE TABLE "managed_mcp_shared_account_agents" (
	"server_id" uuid NOT NULL,
	"mcp_server_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "managed_mcp_shared_account_agents_mcp_server_id_agent_id_pk" PRIMARY KEY("mcp_server_id","agent_id")
);
--> statement-breakpoint
ALTER TABLE "managed_mcp_shared_account_agents" ADD CONSTRAINT "managed_mcp_shared_account_agents_mcp_server_id_managed_mcp_servers_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."managed_mcp_servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_shared_account_agents" ADD CONSTRAINT "managed_mcp_shared_account_agents_account_id_managed_mcp_app_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."managed_mcp_app_accounts"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_shared_account_agents_account" ON "managed_mcp_shared_account_agents" USING btree ("account_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_shared_account_agents_server_agent" ON "managed_mcp_shared_account_agents" USING btree ("server_id","agent_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_shared_account_agents_agent" ON "managed_mcp_shared_account_agents" USING btree ("agent_id");
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_shared_account_agents_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "public"."managed_mcp_app_accounts" a
      JOIN "public"."agents" g ON g."id" = NEW."agent_id" AND g."server_id" = a."server_id"
     WHERE a."id" = NEW."account_id"
       AND a."mcp_server_id" = NEW."mcp_server_id"
       AND a."server_id" = NEW."server_id"
       AND a."kind" = 'shared'
       AND NOT a."is_default"
  ) THEN
    RAISE EXCEPTION 'account_id must be a non-default shared account of the same App, on the Agent''s Server'
      USING ERRCODE = '23514', CONSTRAINT = 'managed_mcp_shared_account_agents_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_shared_account_agents_guard" BEFORE INSERT OR UPDATE ON "public"."managed_mcp_shared_account_agents"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_shared_account_agents_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_app_accounts_default_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."is_default" AND EXISTS (SELECT 1 FROM "public"."managed_mcp_shared_account_agents" WHERE "account_id" = NEW."id") THEN
    RAISE EXCEPTION 'an account with named Agents cannot become the default; clear its list first'
      USING ERRCODE = '23514', CONSTRAINT = 'managed_mcp_app_accounts_default_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_app_accounts_default_guard" BEFORE UPDATE OF "is_default" ON "public"."managed_mcp_app_accounts"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_app_accounts_default_guard"();
--> statement-breakpoint
ALTER TABLE "managed_mcp_shared_account_agents" ADD CONSTRAINT "managed_mcp_shared_account_agents_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_shared_account_agents" ADD CONSTRAINT "managed_mcp_shared_account_agents_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_shared_account_agents" ADD CONSTRAINT "managed_mcp_shared_account_agents_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
