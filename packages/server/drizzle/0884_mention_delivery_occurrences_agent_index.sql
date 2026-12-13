-- mention_delivery_occurrences is large and written on every mention
-- (production 2026-12: 4.6M rows, 2.2 GB heap, ~75k inserts a day). Building
-- idx_mention_delivery_occurrences_agent inside the transactional migrator
-- would block writes to it for minutes. db:migrate:deploy creates it
-- CONCURRENTLY after this migration (db:create-mention-delivery-agent-index)
-- and verifies its catalog shape before starting the new server; local raftdev
-- follows the same steps.
SELECT 1;
