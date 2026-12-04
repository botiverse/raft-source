// What this machine remembers of Computer connections it no longer has
// (`start`, `status` and `doctor` with nothing attached). A server the
// machine was attached to leaves its folder behind when it is disconnected:
// `health.json` with the terminal marker the rejected runner wrote (a revoke
// or exit 77 deletes nothing), and, once `setup` met it, the old
// `runner.state.json` archived as `runner.state.json.unlinked-<time>-<id>.bak`
// (setup.ts archiveUnlinkedRunnerState). `adoption.log` says the machine once
// moved an old daemon over.
//
// Such a machine is not "not attached yet": `attach` would make a new machine
// on the server and leave the agents on the old one. Only names, ids, times
// and reasons are read out; never a key or any other file content.

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readTerminalUnlinked, type TerminalHandshakeRejectionReason, type TerminalUnlinkedMarker } from "./health";
import { adoptionLogPath, isValidServerId, serverDir, serversDir } from "./paths";
import { formatServerSlugDisplay, readServerAttachment } from "./serverState";

const ARCHIVE_NAME = /^runner\.state\.json\.unlinked-.+\.bak$/;

export interface PriorServerConnection {
  serverId: string;
  /** `/<slug>` from the newest archive, when there is one. */
  serverLabel: string | null;
  /** The Computer id the server issued (`serverMachineId`). */
  computerId: string | null;
  /** When the server refused this machine's key, from the terminal marker. */
  disconnectedAt: string | null;
  /** The marker's reason; null without a marker. */
  reason: TerminalMarkerReason | null;
  /** Archived runner state, newest first. */
  archivePaths: string[];
}

export interface LocalComputerHistory {
  servers: PriorServerConnection[];
  /** `adoption.log`, when this machine ever moved an old daemon over. */
  adoptionLogPath: string | null;
}

/** Null when the machine has no trace of an earlier connection (a truly new machine). */
export async function readLocalComputerHistory(slockHome: string): Promise<LocalComputerHistory | null> {
  let entries: string[] = [];
  try {
    entries = await readdir(serversDir(slockHome));
  } catch {
    // no servers folder: nothing was ever attached here
  }
  const servers: PriorServerConnection[] = [];
  for (const serverId of entries.sort()) {
    // A server still attached is the attachment list's, not history (readPriorServerConnection).
    const prior = await readPriorServerConnection(slockHome, serverId);
    if (prior) servers.push(prior);
  }
  const logPath = adoptionLogPath(slockHome);
  const hasAdoptionLog = await stat(logPath).then((s) => s.isFile(), () => false);
  if (servers.length === 0 && !hasAdoptionLog) return null;
  return { servers, adoptionLogPath: hasAdoptionLog ? logPath : null };
}

/**
 * One server's leftover connection, when it is not attached now (null
 * otherwise, or without a marker or archive): what `start`, `doctor` and the
 * target resolver say instead of "attach it" when that server is asked for.
 */
export async function readPriorServerConnection(slockHome: string, serverId: string): Promise<PriorServerConnection | null> {
  if (!isValidServerId(serverId)) return null;
  if (await readServerAttachment(slockHome, serverId).catch(() => null)) return null;
  const dir = serverDir(slockHome, serverId);
  const raw = await readTerminalUnlinked(slockHome, serverId).catch(() => null);
  const marker = raw ? terminalMarkerFacts(raw) : null;
  const names = await readdir(dir).catch(() => [] as string[]);
  // The name carries the archive time (formatUpgradeLogTimestamp sorts as text): newest first.
  const archivePaths = names.filter((name) => ARCHIVE_NAME.test(name)).sort().reverse().map((name) => join(dir, name));
  if (!marker && archivePaths.length === 0) return null;
  const archived = archivePaths[0] ? await readArchivedIdentity(archivePaths[0]) : null;
  return {
    serverId,
    serverLabel: archived?.serverSlug ? formatServerSlugDisplay(archived.serverSlug) : null,
    computerId: marker?.serverMachineId ?? archived?.serverMachineId ?? null,
    disconnectedAt: marker?.at ?? null,
    reason: marker?.reason ?? null,
    archivePaths,
  };
}

/** Only the server slug and Computer id of an archived runner state; the key in it is never read out. */
async function readArchivedIdentity(path: string): Promise<{ serverSlug: string | null; serverMachineId: string | null } | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === "string" && /^[\w./-]{1,200}$/.test(value) ? value : null);
    return { serverSlug: text(parsed.serverSlug), serverMachineId: text(parsed.serverMachineId) };
  } catch {
    return null;
  }
}

export type TerminalMarkerReason = TerminalHandshakeRejectionReason | "unknown";

/** A terminal marker's fields as they may be shown: health.json is a local file, so its shape is checked here. */
export interface TerminalMarkerFacts {
  at: string | null;
  reason: TerminalMarkerReason;
  serverMachineId: string | null;
}

const REASON_TEXT: Record<TerminalMarkerReason, string> = {
  computer_revoked: "the server revoked this Computer's key, computer_revoked",
  computer_machine_unlinked: "the server unlinked this machine, computer_machine_unlinked",
  server_not_found: "the server was deleted, server_not_found",
  unknown: "the server refused this Computer's key, reason not recorded",
};

/** Text read from health.json bound for the terminal: a string, no control characters, bounded. */
function markerText(value: unknown, max: number): string | null {
  if (typeof value !== "string" || !value) return null;
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, max);
}

export function terminalMarkerFacts(marker: TerminalUnlinkedMarker): TerminalMarkerFacts {
  const reason: unknown = marker.reason;
  return {
    at: markerText(marker.at, 64),
    reason: typeof reason === "string" && Object.hasOwn(REASON_TEXT, reason) ? reason as TerminalMarkerReason : "unknown",
    serverMachineId: markerText(marker.serverMachineId, 128),
  };
}

/** Why a terminal marker stopped the runner, for a person: the real reason, with its code. */
export function terminalReasonText(reason: TerminalMarkerReason): string {
  return REASON_TEXT[reason];
}

/**
 * One paragraph for a machine with history and no attachment: where it was
 * attached, when and why that ended, where the old state is, and that an
 * owner's or admin's setup approval (not attach) brings it back.
 */
export function describeLocalComputerHistory(history: LocalComputerHistory): string {
  const parts: string[] = [];
  for (const server of history.servers) {
    const where = server.serverLabel ? `${server.serverLabel} (server ${server.serverId})` : `server ${server.serverId}`;
    const as = server.computerId ? ` as Computer ${server.computerId}` : "";
    const when = server.disconnectedAt ? ` on ${server.disconnectedAt.slice(0, 10)}` : "";
    const why = server.reason ? ` (${terminalReasonText(server.reason)})` : "";
    const archived = server.archivePaths[0] ? ` Old state archived at ${server.archivePaths[0]}.` : "";
    parts.push(`This machine was previously attached to ${where}${as}; it was disconnected${when}${why}.${archived}`);
  }
  if (history.adoptionLogPath) {
    parts.push(`It moved an old daemon over to a Computer before (${history.adoptionLogPath}).`);
  }
  const reconnectable = history.servers.filter((server) => server.reason !== "server_not_found");
  if (reconnectable.length > 0 || history.servers.length === 0) {
    const label = reconnectable.find((server) => server.serverLabel)?.serverLabel ?? "/<server>";
    parts.push(
      "Don't run attach: it creates a new machine on the server, and the agents on this one don't follow. " +
        `Ask an owner or admin of the server to approve \`raft-computer setup ${label}\` to reconnect it.`,
    );
  }
  return parts.join(" ");
}
