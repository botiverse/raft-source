-- migration: transaction_timeout=5s
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "voice_dictation_settlements" (
	"server_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"bucket_date" text NOT NULL,
	"stream_id" text NOT NULL,
	"committed_seconds" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voice_dictation_settlements_pkey" PRIMARY KEY("server_id","user_id","bucket_date","stream_id")
);
--> statement-breakpoint
ALTER TABLE "voice_dictation_settlements" ADD CONSTRAINT "voice_dictation_settlements_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_dictation_settlements" ADD CONSTRAINT "voice_dictation_settlements_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_voice_dictation_settlements_created_at" ON "voice_dictation_settlements" USING btree ("created_at");