-- Hand over a Computer, accept step (#599 PR B): a computer_migrate grant
-- started by `raft-computer handover accept` is bound to the Computer's open
-- handover and to that Computer (deviceLoginGrantService.ts). Plain id
-- columns, no foreign key and no index (nothing looks grants up by them), so
-- this only adds two NULL columns with no default: a catalog change.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
ALTER TABLE "device_login_grants" ADD COLUMN "handover_id" uuid;--> statement-breakpoint
ALTER TABLE "device_login_grants" ADD COLUMN "handover_computer_id" uuid;