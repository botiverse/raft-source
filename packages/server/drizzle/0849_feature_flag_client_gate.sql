-- Flag-level client gate: client OS -> minimum build number (NULL = no gate). Existing flags get NULL
-- and evaluate exactly as before. The CHECK mirrors clientGateError in packages/shared.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "feature_flags" ADD COLUMN "client_gate" jsonb;--> statement-breakpoint
ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_client_gate_valid" CHECK ("feature_flags"."client_gate" IS NULL OR (jsonb_typeof("feature_flags"."client_gate") = 'object' AND "feature_flags"."client_gate" <> '{}'::jsonb AND NOT jsonb_path_exists("feature_flags"."client_gate", '$.keyvalue() ? (!(@.key == "android" || @.key == "ios" || @.key == "ohos") || @.value.type() != "number" || @.value < 0 || @.value > 9007199254740991 || @.value != @.value.floor())')));
