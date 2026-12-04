/**
 * Hand over a Computer, the machine half (#599 PR B, B3; Tenny): when a
 * handover is accepted and the machine row was registered by the previous
 * Attached by (`machines.user_id` = the handover's fromUserId), the
 * registrant moves to the designee too, with `owner_user_id` when it named
 * the previous person as well. Otherwise the previous person's account
 * deletion would revoke the handed-over Computer and delete its machine
 * (accountDeletion requests.ts / cleanup.ts act on `machines.user_id`, and the
 * column cascades on a hard user delete).
 *
 * Reachable from acceptComputerHandover only, inside its transaction, after
 * it locked the parties' rows, the machine row and the Computer row: no route
 * and no CLI command calls it
 * (src/test/computerRegistrantTransfer.structure.test.ts). What it changes for
 * the designee, said in the accept's answer and its audit row
 * (REGISTRANT_TRANSFER_CONSEQUENCES):
 * - they can delete this Computer (the machine row is theirs);
 * - they hold adoption rights on it (a registrant's setup by its id);
 * - its old machine key, if it had one, is retired and stays refused (no
 *   legacy `sk_machine_*` key acts for the designee);
 * - the machine appears in their legacy machines list (legacyMachineService);
 * - they are the person named to ask when someone can't view the context of
 *   an agent on it (agentContextViewStatusService; display only).
 * It never revives anything: a revoked Computer row stays revoked, and the
 * machine's legacy key is retired (legacy_key_migrated_at) if it was not
 * already, so no refused key comes back for the designee.
 */
import { and, eq, isNull } from "drizzle-orm";
import type { ServerRole } from "@botiverse/raft-shared";

import type { DatabaseTransaction } from "../db/index";
import { machines } from "../db/schema";
import { roleMayAttachComputer } from "./computerCredentialService";
import { moveComputerOwnerForHandover } from "./computerOwnerService";
import { clearWorkerRuntimesOnHolderChange } from "./computerSettingsService";
import type { ServerAuditContext } from "./integrationAuditService";


/** What moving the registrant means for the designee, in plain words. */
export const REGISTRANT_TRANSFER_CONSEQUENCES = [
  "You can now delete this Computer.",
  "You hold adoption rights on it: you can set it up again by its id.",
  // The transfer retires it (legacy_key_migrated_at); both legacy-key auth paths refuse that first.
  "Its old machine key, if it had one, is retired and stays refused.",
  // legacyMachineService: a person's legacy machines are the rows registered to them.
  "This machine now appears in your legacy machines list.",
  // agentContextViewStatusService loadAgentComputer: display only, no access.
  "When someone can't view the context of an agent on it, you are now the person they are told to ask (display only).",
] as const;

export type RegistrantTransferResult =
  /**
   * The machine was registered by the previous Attached by: it is the
   * designee's now. `legacyKeyRetired`: its machine key was not yet retired
   * (`legacy_key_migrated_at` null) and is now (never handed on to the designee).
   */
  | { moved: true; ownerMoved: boolean; legacyKeyRetired: boolean }
  /** Registered by someone else (or no one): left as is; `registrantUserId` for the answer. */
  | { moved: false; registrantUserId: string | null };

export type RegistrantTransferRefusal = "registrant_transfer_refused";

/**
 * Move `machines.user_id` (and `owner_user_id` when it equals it) from the
 * handover's fromUserId to its toUserId, in the caller's transaction. The
 * caller holds the machine row (FOR NO KEY UPDATE) and passes the
 * designee's role as read under their member row's lock; their account
 * (retired, deletion pending) is the accept's own check, under the same
 * locks. Refuses (the caller rolls the whole accept back) when the designee
 * may not hold a machine here: not a member, a Guest, or without the
 * fresh-attach rule. The owner moves through the owner service, audited
 * (computer.owner_changed, reason `handover`).
 */
export async function transferMachineRegistrantForHandover(tx: DatabaseTransaction, input: {
  machineId: string;
  serverId: string;
  fromUserId: string;
  toUserId: string;
  toRole: ServerRole | null;
  audit: ServerAuditContext;
}): Promise<RegistrantTransferResult | RegistrantTransferRefusal> {
  const [machine] = await tx
    .select({ name: machines.name, userId: machines.userId, ownerUserId: machines.ownerUserId })
    .from(machines)
    .where(and(eq(machines.id, input.machineId), eq(machines.serverId, input.serverId)));
  if (!machine) return "registrant_transfer_refused";
  if (machine.userId !== input.fromUserId) return { moved: false, registrantUserId: machine.userId };
  if (!input.toRole || input.toRole === "guest" || !roleMayAttachComputer(input.toRole)) return "registrant_transfer_refused";
  const [updated] = await tx
    .update(machines)
    .set({ userId: input.toUserId })
    .where(and(eq(machines.id, input.machineId), eq(machines.userId, input.fromUserId)))
    .returning({ id: machines.id });
  if (!updated) return "registrant_transfer_refused";
  // Revoked stays revoked: a legacy key's standing is decided live from its
  // registrant (legacyMachineKeyStanding.ts), so a key refused because its
  // registrant was a Guest or gone would start working for the designee.
  // Retire it the way a move to a Computer does: legacy_key_migrated_at,
  // which both legacy-key auth paths refuse first. The hash stays: a
  // `revoked:` hash would mark the Computer itself revoked
  // (machineRowTakesAgentsSql) and stop its agents.
  const legacyKeyRetired = (await tx
    .update(machines)
    .set({ legacyKeyMigratedAt: new Date() })
    .where(and(eq(machines.id, input.machineId), isNull(machines.legacyKeyMigratedAt)))
    .returning({ id: machines.id })).length > 0;
  const ownerMoved = machine.ownerUserId === input.fromUserId && await moveComputerOwnerForHandover(tx, {
    serverId: input.serverId,
    machine: { id: input.machineId, name: machine.name },
    previousOwnerUserId: input.fromUserId,
    ownerUserId: input.toUserId,
    audit: input.audit,
  });
  // The connector changed: the runtimes Workers may use there go (an owner move already cleared them).
  if (!ownerMoved) {
    await clearWorkerRuntimesOnHolderChange(tx, { serverId: input.serverId, machineId: input.machineId, reason: "connector_changed", actorUserId: input.toUserId, audit: input.audit });
  }
  return { moved: true, ownerMoved, legacyKeyRetired };
}
