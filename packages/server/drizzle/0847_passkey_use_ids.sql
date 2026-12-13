-- Removing a passkey signs out only the sign-ins that used it (#718;
-- secondFactor/passkeyManagement.ts removePasskey):
--   session_families.sign_in_passkey_id    the passkey (webauthn_credentials.id)
--                                          that completed the sign-in, written
--                                          once by createSession
--   session_families.step_up_passkey_id    the passkey of the latest step-up
--                                          that marked the family verified
--   app_login_requests.step_up_passkey_id  the passkey that answered an app
--                                          web step-up, copied to the family
--                                          when the app redeems the code
-- Plain ids, no foreign key (removed passkey rows are kept), no index (read
-- only inside one person's families, or by the request's own row). No
-- backfill: families created before SESSION_FAMILY_PASSKEY_IDS_CUTOFF
-- (src/db/sessionFamilyPasskeyIds.ts) keep NULL and removal falls back to
-- second_factor_method for them.
--
-- Publication: session_families is not in slock_rw_publication (verified for
-- 0833); app_login_requests is not either (short-lived handoff rows).
--
-- Locks: ADD COLUMN without a default or constraint is catalog-only, taking
-- ACCESS EXCLUSIVE for <1 ms until commit on session_families (hot) and
-- app_login_requests (not hot, small, short-lived rows). 2 s lock wait, then
-- the deploy retries.
-- Rolling deploy: an older replica never reads or writes the columns; a
-- family it creates keeps NULL (removal treats it like one from before).
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
ALTER TABLE "app_login_requests" ADD COLUMN "step_up_passkey_id" uuid;--> statement-breakpoint
ALTER TABLE "session_families" ADD COLUMN "sign_in_passkey_id" uuid;--> statement-breakpoint
ALTER TABLE "session_families" ADD COLUMN "step_up_passkey_id" uuid;
