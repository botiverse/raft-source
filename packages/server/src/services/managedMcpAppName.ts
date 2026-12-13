/**
 * The rules an MCP App's name follows beyond one line of visible text (oneLineName.ts), on every path
 * that sets one: the MCP App routes (`POST /apps`, `PATCH /apps/:id`), the original
 * `POST`/`PATCH /servers` routes, and the automatic rename after a sign-in
 * (managedMcpAppServerName.ts). Follow-up to #wg-apps-ux:#60 (Tenny):
 *
 * - It may not read as Raft (`reservedAppNameBrand`, the rule Raft Apps' names follow: the brand words
 *   with role words around them, look-alike letters included). MCP Apps have no official publisher.
 * - It may not be another App's name on this Server, nor read as one (`foldAppName`: case, accents,
 *   spacing, punctuation and look-alike letters folded away, with and without digits and symbols read
 *   as letters), so "Lіnear" with a Cyrillic і cannot sit next to "Linear".
 *
 * Both are checked only for a new or changed name (`previousName`): an App named before these rules
 * still saves its other fields.
 */
import { appNameReservedMessage, foldAppName, reservedAppNameBrand } from "@botiverse/raft-shared";
import { eq } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../db/index";
import { managedMcpServers } from "../db/schema";
import { ManagedMcpServiceError } from "./managedMcpService";

/** The refusal sentence when `name` reads as Raft, else null. */
export function mcpAppNameReservedRefusal(name: string): string | null {
  const brand = reservedAppNameBrand(name);
  return brand ? appNameReservedMessage(brand) : null;
}

function readings(name: string): string[] {
  return [foldAppName(name), foldAppName(name, { symbolsAsLetters: true })];
}

/**
 * Another App on this Server whose name is `name` or reads as it, or null. Names that fold to
 * nothing (only emoji or punctuation) are compared exactly.
 */
export async function findMcpAppNameClash(
  executor: DatabaseExecutor,
  serverId: string,
  name: string,
  exceptId?: string,
): Promise<{ id: string; name: string; exact: boolean } | null> {
  const rows = await executor
    .select({ id: managedMcpServers.id, name: managedMcpServers.name })
    .from(managedMcpServers)
    .where(eq(managedMcpServers.serverId, serverId));
  const [plain, symbols] = readings(name);
  let lookalike: { id: string; name: string; exact: boolean } | null = null;
  for (const row of rows) {
    if (row.id === exceptId) continue;
    if (row.name === name) return { id: row.id, name: row.name, exact: true };
    if (lookalike) continue;
    const [otherPlain, otherSymbols] = readings(row.name);
    if ((plain && plain === otherPlain) || (symbols && symbols === otherSymbols)) lookalike = { id: row.id, name: row.name, exact: false };
  }
  return lookalike;
}

/**
 * Refuses a new or changed name that reads as Raft (`managed_mcp_app_invalid`) or as another App on
 * this Server (`managed_mcp_app_name_taken`). An unchanged name passes.
 */
export async function assertMcpAppNameAllowed(input: {
  serverId: string;
  name: string;
  exceptId?: string;
  previousName?: string;
  executor?: DatabaseExecutor;
}): Promise<void> {
  if (input.previousName !== undefined && input.previousName === input.name) return;
  const reserved = mcpAppNameReservedRefusal(input.name);
  if (reserved) throw new ManagedMcpServiceError(reserved, "managed_mcp_app_invalid");
  const clash = await findMcpAppNameClash(input.executor ?? getDb(), input.serverId, input.name, input.exceptId);
  if (!clash) return;
  if (clash.exact) throw new ManagedMcpServiceError("An MCP App with this name already exists", "managed_mcp_app_name_taken");
  throw new ManagedMcpServiceError(`This name looks like "${clash.name}", another App here; choose a name that reads differently.`, "managed_mcp_app_name_taken");
}
