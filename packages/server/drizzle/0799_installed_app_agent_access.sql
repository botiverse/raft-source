-- Installed Apps open to all agents or only selected ones (#proj-apps:#102).
-- oauth_client_installs.agent_access: which of the installing Server's agents
-- the App may reach. `all` is today's behaviour; every existing installation
-- gets it through the default, so no App behaves differently after this.
-- `selected`: only agents with an active grant (a person turned them on).
-- oauth_clients.agent_access_default: the mode the App suggests for a new
-- installation; only a preselection, never a permission.
-- Pure metadata: text columns with named CHECKs, like
-- oauth_clients_agent_token_type_valid. ADD COLUMN with a constant default is
-- catalog-only on PostgreSQL 11+ (no rewrite). Both CHECKs are added NOT VALID
-- and stay so: every row holds the new column's default `all`, which satisfies
-- them, so there is no old data to validate; every write from now on is
-- checked. Neither table is in the RisingWave publication.
-- oauth_clients is altered before oauth_client_installs, the order the Agent
-- JWT issuance locks them in. Bound the lock wait: give up after 5 s (the
-- deploy retries) rather than queue every App read behind a long transaction.
-- Rollback: the previous release never reads either column; drop them freely.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN "agent_access_default" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_agent_access_default_valid" CHECK ("oauth_clients"."agent_access_default" IN ('all', 'selected')) NOT VALID;--> statement-breakpoint
ALTER TABLE "oauth_client_installs" ADD COLUMN "agent_access" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_client_installs" ADD CONSTRAINT "oauth_client_installs_agent_access_valid" CHECK ("oauth_client_installs"."agent_access" IN ('all', 'selected')) NOT VALID;
