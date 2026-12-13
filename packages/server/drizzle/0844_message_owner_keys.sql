-- Original 0844 installed message_keys on staging. Preserve its journal timestamp.
-- The DDL will return at the end of the migration queue once production CDC
-- role isolation is verified (architecture task 44).
-- schema-snapshot: unchanged
SELECT 1;
