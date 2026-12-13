-- MCP account model (#wg-apps-ux:#61, page "MCP 账号结构"), additive. Three new, empty tables the
-- new resolver reads behind the Server flag `mcp_account_model` (off: nothing reads them). Rows come
-- from scripts/mcp-account-backfill.ts (an ECS one-off, run per Server right before the flip) and from
-- account writes; this file moves no data.
--
-- - managed_mcp_app_accounts: which Connection is the App's shared account (at most one) or a person's
--   own account (at most one per person per App). Guard trigger: the Connection is on the same App and
--   Server with the same owner_kind and owner. Deleting an account row deletes its Connection (trigger
--   managed_mcp_app_accounts_delete_credential), so no secret outlives its account; deleting the
--   Connection cascades here. Until the old writes stop, a transaction that sets
--   raft.mcp_account_unlink_only = 'on' (the backfill, the old writes' mirror) unlinks without deleting.
-- - managed_mcp_app_exclusions: (App, Agent) pairs the App is not given to. Guard trigger: App and Agent
--   on the row's Server.
-- - managed_mcp_legacy_shared_pins (temporary): Agents kept on a second shared Connection of a
--   multi-shared App until the split step. Guard trigger: a shared Connection of the same App, on the
--   Agent's Server. Removal task: #proj-apps:#142.
-- - managed_mcp_credentials gets a fence trigger: a Connection an account or a legacy pin names can't
--   move to another App or Server (its owner columns are immutable already), and a nullable
--   tool_catalog: the tool list a personal account's sign-in saw, kept with that account and never
--   written into the App's catalogue (Tenny dfd0b785). CHECK: NULL on every shared Connection.
--
-- Rollout: the previous binary ignores the new tables. The fence trigger refuses only an update no
-- code makes (a Connection's mcp_server_id / server_id never change).
--
-- Locks: new tables are empty. The keys to managed_mcp_servers / managed_mcp_credentials (small) come
-- first, the keys to servers, agents and users (hot) last: each takes SHARE ROW EXCLUSIVE on the
-- referenced table, never ACCESS EXCLUSIVE. The new nullable column (no default: catalogue only) and
-- its CHECK take ACCESS EXCLUSIVE on managed_mcp_credentials, a small table, for one scan; the trigger
-- on it then needs nothing more. 2 s lock wait, then the deploy retries.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE TABLE "managed_mcp_app_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"server_id" uuid NOT NULL,
	"mcp_server_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"owner_user_id" uuid,
	"connection_id" uuid NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "managed_mcp_app_accounts_kind_owner" CHECK (("managed_mcp_app_accounts"."kind" = 'shared' AND "managed_mcp_app_accounts"."owner_user_id" IS NULL) OR ("managed_mcp_app_accounts"."kind" = 'personal' AND "managed_mcp_app_accounts"."owner_user_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "managed_mcp_app_exclusions" (
	"server_id" uuid NOT NULL,
	"mcp_server_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"source" text NOT NULL,
	"excluded_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "managed_mcp_app_exclusions_mcp_server_id_agent_id_pk" PRIMARY KEY("mcp_server_id","agent_id"),
	CONSTRAINT "managed_mcp_app_exclusions_source_valid" CHECK ("managed_mcp_app_exclusions"."source" IN ('admin', 'migrated_disabled', 'migrated_unvouched', 'migrated_dead_pin'))
);
--> statement-breakpoint
CREATE TABLE "managed_mcp_legacy_shared_pins" (
	"server_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"mcp_server_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "managed_mcp_legacy_shared_pins_agent_id_mcp_server_id_pk" PRIMARY KEY("agent_id","mcp_server_id")
);
--> statement-breakpoint
ALTER TABLE "managed_mcp_credentials" ADD COLUMN "tool_catalog" jsonb;
--> statement-breakpoint
ALTER TABLE "managed_mcp_credentials" ADD CONSTRAINT "managed_mcp_credentials_tool_catalog_personal_only" CHECK ("managed_mcp_credentials"."tool_catalog" IS NULL OR "managed_mcp_credentials"."owner_kind" = 'personal');
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD CONSTRAINT "managed_mcp_app_accounts_mcp_server_id_managed_mcp_servers_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."managed_mcp_servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD CONSTRAINT "managed_mcp_app_accounts_connection_id_managed_mcp_credentials_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."managed_mcp_credentials"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" ADD CONSTRAINT "managed_mcp_app_exclusions_mcp_server_id_managed_mcp_servers_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."managed_mcp_servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_legacy_shared_pins" ADD CONSTRAINT "managed_mcp_legacy_shared_pins_mcp_server_id_managed_mcp_servers_id_fk" FOREIGN KEY ("mcp_server_id") REFERENCES "public"."managed_mcp_servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_legacy_shared_pins" ADD CONSTRAINT "managed_mcp_legacy_shared_pins_connection_id_managed_mcp_credentials_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."managed_mcp_credentials"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_managed_mcp_app_accounts_connection" ON "managed_mcp_app_accounts" USING btree ("connection_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_managed_mcp_app_accounts_shared" ON "managed_mcp_app_accounts" USING btree ("mcp_server_id") WHERE "managed_mcp_app_accounts"."kind" = 'shared';
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_managed_mcp_app_accounts_personal" ON "managed_mcp_app_accounts" USING btree ("mcp_server_id","owner_user_id") WHERE "managed_mcp_app_accounts"."kind" = 'personal';
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_app_accounts_server" ON "managed_mcp_app_accounts" USING btree ("server_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_app_accounts_owner" ON "managed_mcp_app_accounts" USING btree ("owner_user_id") WHERE "managed_mcp_app_accounts"."owner_user_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_app_exclusions_server_agent" ON "managed_mcp_app_exclusions" USING btree ("server_id","agent_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_app_exclusions_agent" ON "managed_mcp_app_exclusions" USING btree ("agent_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_legacy_shared_pins_server" ON "managed_mcp_legacy_shared_pins" USING btree ("server_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_legacy_shared_pins_mcp_server" ON "managed_mcp_legacy_shared_pins" USING btree ("mcp_server_id");
--> statement-breakpoint
CREATE INDEX "idx_managed_mcp_legacy_shared_pins_connection" ON "managed_mcp_legacy_shared_pins" USING btree ("connection_id");
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_app_accounts_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "public"."managed_mcp_credentials" c
      JOIN "public"."managed_mcp_servers" s ON s."id" = c."mcp_server_id"
     WHERE c."id" = NEW."connection_id"
       AND c."mcp_server_id" = NEW."mcp_server_id"
       AND c."server_id" = NEW."server_id"
       AND s."server_id" = NEW."server_id"
       AND c."owner_kind" = NEW."kind"
       AND c."owner_user_id" IS NOT DISTINCT FROM NEW."owner_user_id"
  ) THEN
    RAISE EXCEPTION 'connection_id must be a Connection of the same App and Server, with the account''s kind and owner'
      USING ERRCODE = '23514', CONSTRAINT = 'managed_mcp_app_accounts_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_app_accounts_guard" BEFORE INSERT OR UPDATE ON "public"."managed_mcp_app_accounts"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_app_accounts_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_app_accounts_delete_credential"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- TEMPORARY, while the old model still reads managed_mcp_credentials: the backfill and the old
  -- writes' mirror may only unlink an account whose Connection the old model still uses (an App
  -- whose default was given up), in a transaction that says so. Removed with the old writes.
  IF current_setting('raft.mcp_account_unlink_only', true) = 'on' THEN
    RETURN OLD;
  END IF;
  -- A no-op when the Connection's own delete cascaded here.
  DELETE FROM "public"."managed_mcp_credentials" WHERE "id" = OLD."connection_id";
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_app_accounts_delete_credential" AFTER DELETE ON "public"."managed_mcp_app_accounts"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_app_accounts_delete_credential"();
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_app_exclusions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "public"."managed_mcp_servers" s
      JOIN "public"."agents" a ON a."id" = NEW."agent_id" AND a."server_id" = s."server_id"
     WHERE s."id" = NEW."mcp_server_id"
       AND s."server_id" = NEW."server_id"
  ) THEN
    RAISE EXCEPTION 'the App and the Agent must be on the exclusion''s Server'
      USING ERRCODE = '23514', CONSTRAINT = 'managed_mcp_app_exclusions_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_app_exclusions_guard" BEFORE INSERT OR UPDATE ON "public"."managed_mcp_app_exclusions"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_app_exclusions_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_legacy_shared_pins_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "public"."managed_mcp_credentials" c
      JOIN "public"."agents" a ON a."id" = NEW."agent_id" AND a."server_id" = c."server_id"
     WHERE c."id" = NEW."connection_id"
       AND c."mcp_server_id" = NEW."mcp_server_id"
       AND c."server_id" = NEW."server_id"
       AND c."owner_kind" = 'shared'
  ) THEN
    RAISE EXCEPTION 'connection_id must be a shared Connection of the same App, on the Agent''s Server'
      USING ERRCODE = '23514', CONSTRAINT = 'managed_mcp_legacy_shared_pins_guard';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_legacy_shared_pins_guard" BEFORE INSERT OR UPDATE ON "public"."managed_mcp_legacy_shared_pins"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_legacy_shared_pins_guard"();
--> statement-breakpoint
CREATE FUNCTION "public"."managed_mcp_credentials_account_fence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."mcp_server_id" IS DISTINCT FROM OLD."mcp_server_id" OR NEW."server_id" IS DISTINCT FROM OLD."server_id")
     AND (EXISTS (SELECT 1 FROM "public"."managed_mcp_app_accounts" WHERE "connection_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "public"."managed_mcp_legacy_shared_pins" WHERE "connection_id" = OLD."id")) THEN
    RAISE EXCEPTION 'a Connection an MCP account or a legacy pin names cannot move to another App or Server'
      USING ERRCODE = '23514', CONSTRAINT = 'managed_mcp_credentials_account_fence';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "managed_mcp_credentials_account_fence" BEFORE UPDATE OF "mcp_server_id", "server_id" ON "public"."managed_mcp_credentials"
  FOR EACH ROW EXECUTE FUNCTION "public"."managed_mcp_credentials_account_fence"();
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD CONSTRAINT "managed_mcp_app_accounts_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD CONSTRAINT "managed_mcp_app_accounts_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_accounts" ADD CONSTRAINT "managed_mcp_app_accounts_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" ADD CONSTRAINT "managed_mcp_app_exclusions_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" ADD CONSTRAINT "managed_mcp_app_exclusions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_app_exclusions" ADD CONSTRAINT "managed_mcp_app_exclusions_excluded_by_user_id_users_id_fk" FOREIGN KEY ("excluded_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_legacy_shared_pins" ADD CONSTRAINT "managed_mcp_legacy_shared_pins_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "managed_mcp_legacy_shared_pins" ADD CONSTRAINT "managed_mcp_legacy_shared_pins_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
