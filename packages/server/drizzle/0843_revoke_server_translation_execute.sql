-- schema-snapshot: unchanged (function privileges only)
-- Translations are saved by the separate Release App.
REVOKE EXECUTE ON FUNCTION public.release_note_translations_write(text,text,text,jsonb)
  FROM slock_server_rw;
