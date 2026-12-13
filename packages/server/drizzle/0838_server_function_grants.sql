-- schema-snapshot: unchanged (function privileges only)
-- Runtime calls: oauthClientKeys.ts and releaseNoteTranslations.ts.
GRANT EXECUTE ON FUNCTION public.oauth_client_change_key(uuid,text,boolean,text,uuid,text,text)
  TO slock_server_rw;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.release_note_translations_write(text,text,text,jsonb)
  TO slock_server_rw;
