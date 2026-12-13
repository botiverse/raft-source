-- Recommended MCP Apps (mcp-06, #wg-apps-ux:#60): Discover's card says what agents can do with the
-- service, in one sentence. The setup notes the descriptions carried ("Register an OAuth client
-- before connecting.") move to `setup_note`, served for the web to show where an account is
-- connected (the web reads it in a follow-up). Nullable; App Admin's template functions do not
-- write it (v2/v3 leave it as it is), and its column grant is unchanged: App Admin reads listed
-- columns only.
--
-- Google Workspace templates get no note: the Connection form already walks through their setup
-- (managedMcpOAuthClientPolicy), and a deployment with Raft's own Google client needs none.
--
-- The backfill rewrites a description only while it is still the text the catalog was seeded with
-- (0418, 0444, 0696), so a description an admin wrote stays. A changed row's revision goes up, so
-- an App Admin form opened before this cannot save the old text back without a conflict.
--
-- Apps made from a template copied its description into their own profile (the add dialog sends
-- it), so their cards still read as setup notes: an App's description is rewritten too, only while
-- it is still exactly its template's seeded text (a description someone edited stays).
--
-- mcp_app_templates is a small, rarely written catalog (about twenty rows); managed_mcp_servers
-- rows are matched by template key and exact text. Under a short lock timeout (the deploy retries).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "mcp_app_templates" ADD COLUMN "setup_note" text;--> statement-breakpoint
ALTER TABLE "mcp_app_templates" ADD CONSTRAINT "mcp_app_templates_setup_note_valid" CHECK ("mcp_app_templates"."setup_note" IS NULL OR length(btrim("mcp_app_templates"."setup_note")) BETWEEN 1 AND 500);--> statement-breakpoint
UPDATE "mcp_app_templates" AS t
SET "description" = CASE WHEN t."description" = v.seeded_description THEN v.description ELSE t."description" END,
    "setup_note" = COALESCE(t."setup_note", v.setup_note),
    "revision" = t."revision" + 1,
    "updated_at" = now()
FROM (VALUES
  ('notion', 'Search and update the Notion workspace you authorize.', 'Let agents search, read, and edit your Notion pages.', NULL),
  ('linear', 'Find, create, and update Linear issues, projects, and comments.', 'Let agents find, create, and update Linear issues, projects, and comments.', NULL),
  ('atlassian', 'Issues and knowledge in the Atlassian site you authorize.', 'Let agents look up, create, and update Jira issues and Confluence pages.', NULL),
  ('figma', 'Design context from Figma. Account access and OAuth client compatibility must be verified.', 'Let agents read design context, variables, and screenshots from your Figma files.', 'Account access and OAuth client compatibility must be verified.'),
  ('gmail', 'Email access. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read email, draft replies, and tidy your inbox.', NULL),
  ('drive', 'Files and search. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents find, read, and create files in Google Drive.', NULL),
  ('calendar', 'Calendars and events. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents check your calendars and add or update events.', NULL),
  ('sentry', 'Errors and debugging context in your Sentry organization.', 'Let agents look into errors and issues in your Sentry organization.', NULL),
  ('airtable', 'Bases and records in the Airtable workspace you authorize.', 'Let agents read and update records in your Airtable bases.', NULL),
  ('monday', 'Boards and work items. Workspace administrators may need to allow the callback URL.', 'Let agents read and update boards and items in monday.com.', 'Workspace administrators may need to allow the callback URL.'),
  ('asana', 'Tasks and projects. Register an OAuth client before connecting.', 'Let agents find, create, and update Asana tasks and projects.', 'Register an OAuth client before connecting.'),
  ('hubspot', 'CRM context. Requires a HubSpot auth app and account authorization.', 'Let agents look up contacts, companies, and deals in HubSpot.', 'Requires a HubSpot auth app and account authorization.'),
  ('stripe', 'Stripe account tools. Choose a test account and review tool permissions before use.', 'Let agents look up customers, payments, and subscriptions in Stripe.', 'Choose a test account and review tool permissions before use.'),
  ('supabase', 'Supabase projects. Project-specific URL parameters are not yet supported by Raft.', 'Let agents query databases and manage your Supabase projects.', 'Project-specific URL parameters are not yet supported by Raft.'),
  ('sheets', 'Spreadsheets. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read and edit your Google Sheets spreadsheets.', NULL),
  ('docs', 'Documents. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read and edit your Google Docs documents.', NULL),
  ('slides', 'Presentations. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read and edit your Google Slides presentations.', NULL),
  ('workiq', 'Microsoft 365 context. Requires tenant setup, delegated permissions, and an OAuth client.', 'Let agents find answers in your Microsoft 365 email, files, and meetings.', 'Requires tenant setup, delegated permissions, and an OAuth client.'),
  ('canva', 'Designs in your Canva account. Requires OAuth client setup before connecting.', 'Let agents find, create, and edit designs in your Canva account.', 'Requires OAuth client setup before connecting.'),
  ('perplexity', 'Web search and cited answers from Perplexity, using the Perplexity account you sign in with.', 'Let agents search the web and get cited answers from Perplexity.', NULL)
) AS v(key, seeded_description, description, setup_note)
WHERE t."key" = v.key
  AND (t."description" = v.seeded_description OR (v.setup_note IS NOT NULL AND t."setup_note" IS NULL));--> statement-breakpoint
UPDATE "managed_mcp_servers" AS a
SET "description" = v.description,
    "updated_at" = now()
FROM (VALUES
  ('notion', 'Search and update the Notion workspace you authorize.', 'Let agents search, read, and edit your Notion pages.'),
  ('linear', 'Find, create, and update Linear issues, projects, and comments.', 'Let agents find, create, and update Linear issues, projects, and comments.'),
  ('atlassian', 'Issues and knowledge in the Atlassian site you authorize.', 'Let agents look up, create, and update Jira issues and Confluence pages.'),
  ('figma', 'Design context from Figma. Account access and OAuth client compatibility must be verified.', 'Let agents read design context, variables, and screenshots from your Figma files.'),
  ('gmail', 'Email access. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read email, draft replies, and tidy your inbox.'),
  ('drive', 'Files and search. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents find, read, and create files in Google Drive.'),
  ('calendar', 'Calendars and events. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents check your calendars and add or update events.'),
  ('sentry', 'Errors and debugging context in your Sentry organization.', 'Let agents look into errors and issues in your Sentry organization.'),
  ('airtable', 'Bases and records in the Airtable workspace you authorize.', 'Let agents read and update records in your Airtable bases.'),
  ('monday', 'Boards and work items. Workspace administrators may need to allow the callback URL.', 'Let agents read and update boards and items in monday.com.'),
  ('asana', 'Tasks and projects. Register an OAuth client before connecting.', 'Let agents find, create, and update Asana tasks and projects.'),
  ('hubspot', 'CRM context. Requires a HubSpot auth app and account authorization.', 'Let agents look up contacts, companies, and deals in HubSpot.'),
  ('stripe', 'Stripe account tools. Choose a test account and review tool permissions before use.', 'Let agents look up customers, payments, and subscriptions in Stripe.'),
  ('supabase', 'Supabase projects. Project-specific URL parameters are not yet supported by Raft.', 'Let agents query databases and manage your Supabase projects.'),
  ('sheets', 'Spreadsheets. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read and edit your Google Sheets spreadsheets.'),
  ('docs', 'Documents. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read and edit your Google Docs documents.'),
  ('slides', 'Presentations. Requires Google Workspace Developer Preview, API enablement, and an OAuth client.', 'Let agents read and edit your Google Slides presentations.'),
  ('workiq', 'Microsoft 365 context. Requires tenant setup, delegated permissions, and an OAuth client.', 'Let agents find answers in your Microsoft 365 email, files, and meetings.'),
  ('canva', 'Designs in your Canva account. Requires OAuth client setup before connecting.', 'Let agents find, create, and edit designs in your Canva account.'),
  ('perplexity', 'Web search and cited answers from Perplexity, using the Perplexity account you sign in with.', 'Let agents search the web and get cited answers from Perplexity.')
) AS v(key, seeded_description, description)
WHERE a."template_key" = v.key
  AND a."description" = v.seeded_description;
