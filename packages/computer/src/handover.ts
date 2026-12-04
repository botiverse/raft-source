// `raft-computer handover accept <server>` (#599 PR B; 更换授权人): the
// person a Computer is being handed over to takes it over, on that machine.
//
//   1. This machine reads its pending handover with its own key
//      (GET /internal/computer/self `pendingHandover`). None pending, or the
//      key is no longer accepted: nothing to accept (a machine without a live
//      key can't be handed over; it is deleted, or attached again after a
//      revoke).
//   2. A one-time approval in the browser, bound to that handover: only the
//      designee can approve it, with their own account (computer_migrate
//      grant with handoverId + computerId; services/migrateGrant.ts).
//   3. POST /internal/computer/handover/accept with this machine's current
//      key and the approval's token. The server rotates the key: the old one
//      stops working at once, the new one is in the answer, the designee is
//      the Computer's Attached by. Runner credentials the machine issued get 5
//      minutes, renewed with the new key once the daemon reconnects.
//   4. The new key is written here (runner.state.json) and the service is
//      restarted so the daemon connects with it.
//
// The answer of step 3 is the only copy of the new key. If it is lost (the
// network, or this process dies before step 4), the old key is already dead:
// `raft-computer setup <server> --machine <id>`, approved by the designee,
// resumes this same Computer (adoption resume: same machine, same agents) and
// writes a fresh key. Every failure says so where it applies.
import { ComputerSelfClient, type ComputerSelfResult, type HandoverAcceptResult } from "./apiClient";
import { fail, info } from "./output";
import { resolveRaftHome } from "./paths";
import { formatServerSlugDisplay, readServerAttachment, writeServerAttachment } from "./serverState";
import { resolveTargetServerId } from "./targetServer";
import { oneLine } from "./detach";
import { requestMigrateApproval } from "./services/migrateGrant";
import { ComputerServiceError } from "./services/errors";
import { presentDeviceCode } from "./deviceApprovalPrompt";

export interface HandoverAcceptDeps {
  resolveRaftHome?: typeof resolveRaftHome;
  resolveTargetServerId?: typeof resolveTargetServerId;
  readSelf?: (serverUrl: string, apiKey: string) => Promise<ComputerSelfResult>;
  requestApproval?: typeof requestMigrateApproval;
  accept?: (serverUrl: string, apiKey: string, migrateToken: string) => Promise<HandoverAcceptResult>;
  writeAttachment?: typeof writeServerAttachment;
  /** Restart this server's runner with the new key (cli.ts passes runRestartCommand). */
  restart?: () => Promise<void>;
  info?: (line: string) => void;
  /** Prints the approval page and code (default: the prompt every approval flow prints). */
  presentDeviceCode?: typeof presentDeviceCode;
}

/** The recovery for a lost answer: the designee's own approval resumes this same Computer. */
export function lostResultRecovery(label: string, machineId: string): string {
  return `If this command's result was lost, run \`raft-computer setup ${label} --machine ${machineId}\` and approve with your own account: it reconnects this same Computer with its agents.`;
}

export const RECONNECT_GRACE_NOTE =
  "If this Computer doesn't reconnect within 5 minutes, agents running now get 401 and recover at their next start.";

export async function runHandoverAccept(opts: { serverSlug: string }, deps: HandoverAcceptDeps = {}): Promise<void> {
  const emit = deps.info ?? info;
  const slockHome = (deps.resolveRaftHome ?? resolveRaftHome)();
  const serverId = await (deps.resolveTargetServerId ?? resolveTargetServerId)({ server: opts.serverSlug });
  const attachment = await readServerAttachment(slockHome, serverId);
  if (!attachment) {
    fail("NOT_ATTACHED", `Server ${formatServerSlugDisplay(opts.serverSlug)} is not attached to this machine. A handover needs the Computer's own key here.`);
  }
  const label = formatServerSlugDisplay(attachment.serverSlug ?? opts.serverSlug);
  const retry = `raft-computer handover accept ${label}`;

  const self = await (deps.readSelf ?? ((url, key) => new ComputerSelfClient(url, key).self()))(attachment.serverUrl, attachment.apiKey);
  if (self.status === "route_unavailable") {
    fail("HANDOVER_SERVER_TOO_OLD", `The server for ${label} is too old to hand over a Computer. Nothing was changed.`);
  }
  if (self.status === "unauthorized") {
    fail(
      "HANDOVER_KEY_REFUSED",
      `The server for ${label} no longer accepts this machine's key (${self.code}), so it can't be handed over from here. ` +
        "Delete this Computer on the web, or set it up again after it was disconnected. Nothing was changed.",
    );
  }
  if (self.status === "error") {
    fail("HANDOVER_SERVER_UNREACHABLE", `Could not read this Computer on ${label} (${self.code}). Nothing was changed. Check the network and run \`${retry}\` again.`);
  }
  const pending = self.pendingHandover;
  if (!pending) {
    fail(
      "HANDOVER_NONE",
      `No handover of this Computer is pending on ${label}. The person who attached it, or an owner or admin of the server, hands it over to you from the Computer's page on the web. Nothing was changed.`,
    );
  }
  const computerName = oneLine(self.computer.computerName) || "this Computer";
  const machineId = self.computer.machineId;
  emit(`Taking over ${computerName} on ${label} for ${oneLine(pending.toName) || "its designee"}.`);
  emit("Approve in the browser with that account: this Computer is then attached by you.");

  let migrateToken: string;
  // The designee types this code on the approval page: without it nobody can approve.
  let stopEnterToOpen: (() => void) | undefined;
  try {
    const approval = await (deps.requestApproval ?? requestMigrateApproval)(
      {
        serverSlug: attachment.serverSlug ?? opts.serverSlug,
        serverUrl: attachment.serverUrl,
        slockHome,
        retryCommand: retry,
        handover: { handoverId: pending.handoverId, computerId: pending.computerId },
      },
      {
        onEvent: (event) => {
          if (event.kind !== "login.device-code") return;
          stopEnterToOpen?.();
          stopEnterToOpen = (deps.presentDeviceCode ?? presentDeviceCode)(event, {
            purpose: "approval",
            serverSlug: attachment.serverSlug ?? opts.serverSlug,
          });
        },
      },
    );
    if (approval.outcome !== "approved") {
      fail("HANDOVER_SERVER_TOO_OLD", `The server for ${label} is too old to hand over a Computer. Nothing was changed.`);
    }
    migrateToken = approval.credential.migrateToken;
  } catch (err) {
    if (err instanceof ComputerServiceError) fail(err.code, err.message);
    throw err;
  } finally {
    stopEnterToOpen?.();
  }

  // The recovery below (setup --machine) recognizes this attachment by its
  // machine id: record it first if an older attach left it out.
  if (!attachment.machineId) {
    await (deps.writeAttachment ?? writeServerAttachment)(slockHome, { ...attachment, machineId });
  }
  // From here the server may rotate the key: say how to recover before asking.
  emit(lostResultRecovery(label, machineId));
  const result = await (deps.accept ?? ((url, key, token) => new ComputerSelfClient(url, key).acceptHandover(token)))(attachment.serverUrl, attachment.apiKey, migrateToken);
  if (result.status === "refused") {
    fail("HANDOVER_REFUSED", `${oneLine(result.error) || "The server did not accept the handover."} Nothing was changed on this machine.`);
  }
  if (result.status === "route_unavailable") {
    fail("HANDOVER_SERVER_TOO_OLD", `The server for ${label} is too old to hand over a Computer. Nothing was changed.`);
  }
  if (result.status !== "accepted") {
    // No usable answer: the server may have rotated the key, and its new copy was never received here.
    fail("HANDOVER_RESULT_UNKNOWN", `Couldn't tell whether the handover completed (${result.code}). ${lostResultRecovery(label, machineId)}`);
  }

  try {
    await (deps.writeAttachment ?? writeServerAttachment)(slockHome, { ...attachment, machineId, apiKey: result.apiKey });
  } catch (err) {
    fail(
      "HANDOVER_LOCAL_WRITE_FAILED",
      `The handover completed on ${label}, but the new key could not be saved here (${err instanceof Error ? err.message : String(err)}). ${lostResultRecovery(label, machineId)}`,
    );
  }
  emit(`Handed over: ${computerName} on ${label} is now attached by you. The old key no longer works; this machine uses the new one.`);
  // The machine row (B3): said only when it moved, or when a third person still holds it.
  if (result.registrant?.moved) {
    emit("This machine is now registered to you as well:");
    for (const line of result.registrant.consequences) emit(`  ${oneLine(line)}`);
  } else if (result.registrant && result.registrant.registeredBy) {
    const by = oneLine(result.registrant.registeredBy);
    emit(`This machine stays registered to ${by}: the Computer still depends on ${by}'s account (if that account is deleted, so is this Computer).`);
  }
  if (deps.restart) {
    try {
      await deps.restart();
    } catch (err) {
      emit(`The new key is saved, but restarting failed (${err instanceof Error ? err.message : String(err)}). Run \`raft-computer restart ${label}\`.`);
    }
  }
  emit(RECONNECT_GRACE_NOTE);
  emit("The Claude and Codex sign-ins of the person who attached this Computer before you stay in use on this machine until they sign out here: sign in with your own.");
}
