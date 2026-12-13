/**
 * mcp-09 (#wg-apps-ux:#60): an MCP App added by its URL whose server needs a sign-in cannot say its
 * name before one (the probe gets a 401, not an `initialize` answer), so the add flow names it by
 * its host (`mcp.linear.app`). After a sign-in completes, the handshake's `serverInfo` names the
 * service: the App takes that name, once, while its name is still the host.
 *
 * The name is third-party text taken without a person's press, so it gets every rule a name a person
 * types gets, and more:
 * - plain one-line text: it comes from `mcpStoredServerInfo` (managedMcpServerSuggestion.ts: control,
 *   format and bidi characters removed, NFC, cut to APP_NAME_MAX_LENGTH), checked again here with the
 *   App-name rule (oneLineName.ts), so nothing a person could not save is saved;
 * - never a name that reads as Raft (`reservedAppNameBrand`, the rule for Raft Apps' names, look-alike
 *   letters included), and never a recommended App's name ("Notion") unless the App's server is that
 *   recommended App's host: a URL App must not pass for one Raft maintains;
 * - never another App's name on this Server, nor one that reads as it (managedMcpAppName.ts; the
 *   name stays the host instead);
 * - only by a sign-in of someone who may rename the App (`manageIntegrations`, as `PATCH /apps/:id`);
 * - only while the name is the host and the App is the one signed in to (same configuration): a name a
 *   person typed or changed is never replaced, and nor is one this already set.
 *
 * Best effort: a sign-in never fails because of it. Audited as `mcp_app.renamed` in the same
 * transaction as the rename.
 */
import { APP_NAME_MAX_LENGTH, currentDate, foldAppName, reservedAppNameBrand } from "@botiverse/raft-shared";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { managedMcpServers } from "../db/schema";
import { actorHasServerCapabilityInServer } from "../lib/actorPermissions";
import { recordIntegrationAuditEvent } from "./integrationAuditService";
import { findMcpAppNameClash } from "./managedMcpAppName";
import { postgresConstraintName, postgresErrorCode } from "./managedMcpConnectionCardService";
import { mcpAppSourceKind } from "./managedMcpService";
import type { McpStoredServerInfo } from "./managedMcpServerSuggestion";
import { listMcpAppTemplates } from "./mcpAppTemplates";
import { hasHiddenNameCharacter, oneLineNameLength } from "./oneLineName";

type AppRow = typeof managedMcpServers.$inferSelect;

export type McpAppServerNameOutcome =
  | "renamed"
  | "no_name"
  | "not_host_name"
  | "not_permitted"
  | "reserved"
  | "recommended_name"
  | "taken"
  | "changed"
  | "failed";

/** The endpoint's host, or null. */
export function mcpAppHostName(endpointUrl: string): string | null {
  try {
    return new URL(endpointUrl).hostname || null;
  } catch {
    return null;
  }
}

/** The name the add flow gives an App it has no other name for: its host, cut to an App name's limit (AddServiceDialog). */
export function mcpAppHostDefaultName(endpointUrl: string): string | null {
  const host = mcpAppHostName(endpointUrl);
  return host ? Array.from(host).slice(0, APP_NAME_MAX_LENGTH).join("") : null;
}

/**
 * The name the server gives itself: `serverInfo.title` (MCP 2025-06-18+) when it has one, else
 * `serverInfo.name`; null when nothing is left after the App-name rule.
 */
export function mcpAppServerName(info: McpStoredServerInfo | null | undefined): string | null {
  const raw = info?.suggested?.title || info?.suggested?.name || info?.name;
  const name = raw?.trim();
  if (!name || hasHiddenNameCharacter(name) || oneLineNameLength(name) > APP_NAME_MAX_LENGTH) return null;
  return name;
}

/** Whether `name` reads as a recommended App's name while the App's server is not that App's host. */
async function passesForRecommendedApp(name: string, host: string): Promise<boolean> {
  const reads = (value: string) => [foldAppName(value), foldAppName(value, { symbolsAsLetters: true })];
  const [plain, symbols] = reads(name);
  return (await listMcpAppTemplates()).some((template) => {
    if (mcpAppHostName(template.endpointUrl) === host) return false;
    const [templatePlain, templateSymbols] = reads(template.name);
    return plain === templatePlain || symbols === templateSymbols;
  });
}

function isNameTaken(error: unknown): boolean {
  return postgresErrorCode(error) === "23505" && postgresConstraintName(error) === "idx_managed_mcp_servers_server_name";
}

/**
 * After a completed sign-in: names the App after its server (see the file comment). `app` is the
 * App as the sign-in saw it; the rename is fenced on its configuration and on its name still being
 * the host. Never throws.
 */
export async function nameMcpAppAfterSignIn(input: {
  app: Pick<AppRow, "id" | "serverId" | "name" | "endpointUrl" | "configVersion" | "sourceKind" | "provider">;
  serverInfo: McpStoredServerInfo | null | undefined;
  signedInByUserId: string;
}): Promise<McpAppServerNameOutcome> {
  try {
    return await rename(input);
  } catch (error) {
    if (isNameTaken(error)) return "taken";
    // Never the name: it is the server's text.
    console.error("[MCP] naming an App after its server failed", error instanceof Error ? error.name : "unknown");
    return "failed";
  }
}

async function rename(input: Parameters<typeof nameMcpAppAfterSignIn>[0]): Promise<McpAppServerNameOutcome> {
  const { app } = input;
  const host = mcpAppHostDefaultName(app.endpointUrl);
  if (mcpAppSourceKind(app) !== "url" || !host || app.name !== host) return "not_host_name";
  const name = mcpAppServerName(input.serverInfo);
  if (!name || name === host) return "no_name";
  if (!(await actorHasServerCapabilityInServer(app.serverId, "user", input.signedInByUserId, "manageIntegrations"))) return "not_permitted";
  if (reservedAppNameBrand(name)) return "reserved";
  if (await passesForRecommendedApp(name, mcpAppHostName(app.endpointUrl)!)) return "recommended_name";
  return getDb().transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: managedMcpServers.id, name: managedMcpServers.name })
      .from(managedMcpServers)
      .where(and(
        eq(managedMcpServers.id, app.id),
        eq(managedMcpServers.serverId, app.serverId),
        eq(managedMcpServers.configVersion, app.configVersion),
        eq(managedMcpServers.endpointUrl, app.endpointUrl),
      ))
      .for("update");
    if (!locked) return "changed";
    if (locked.name !== host) return "not_host_name";
    // Nor another App's name here, or one that reads as it (managedMcpAppName.ts).
    if (await findMcpAppNameClash(tx, app.serverId, name, app.id)) return "taken";
    await tx.update(managedMcpServers).set({ name, updatedAt: currentDate() }).where(eq(managedMcpServers.id, app.id));
    await recordIntegrationAuditEvent({
      serverId: app.serverId,
      eventType: "mcp_app.renamed",
      outcome: "success",
      source: "system",
      actor: { type: "system" },
      requester: { type: "human", id: input.signedInByUserId },
      subject: { type: "app", id: app.id },
      target: { type: "managed_mcp_server", id: app.id },
      metadata: { appId: app.id, appName: name, previousName: host, reason: "server_info" },
    }, tx);
    return "renamed";
  });
}
