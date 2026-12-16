import { PRIVATE_NETWORK_GRANT_MAX_RANGES, parsePrivateNetworkRange } from "@botiverse/raft-shared/src/privateNetworkGrant";
import { z } from "zod";

/**
 * Private-network access of an App made on this Server (#proj-apps:#169), as
 * GET /integrations/clients/:id/private-network-access answers its owners and
 * admins (anyone else: 404, no section). A grant lets agents on this Server's
 * self-hosted Computers reach the App at its exact manifest origin where the
 * name resolves to private addresses inside the ranges an owner or admin wrote.
 * The server decides everything; the web draws the answer:
 * - `ineligibleReason`: why the App cannot have a grant (`not_server_private`:
 *   shared or published; `disabled`: turned off); null, it can;
 * - `manifestOrigin`: the origin a grant must name, exactly; null, the App has
 *   no https agent manifest URL (nothing to allow);
 * - `grant`: the one in place, with `inForce` false while it gives agents
 *   nothing (the App is not eligible now, or its manifest moved).
 */
export type AppPrivateNetworkAccess = {
  appName: string;
  ineligibleReason: "not_server_private" | "disabled" | null;
  manifestOrigin: string | null;
  grant: null | {
    origin: string;
    addressRanges: string[];
    inForce: boolean;
    updatedAt: string;
    updatedBy: { id: string; name: string } | null;
  };
};

const updatedBySchema = z.object({ id: z.string(), name: z.string() }).nullable();

const viewSchema = z.object({
  app: z.object({ name: z.string() }),
  // An unknown reason from a newer server still means "cannot have one".
  ineligibleReason: z.string().nullable(),
  manifestOrigin: z.string().min(1).nullable(),
  grant: z.object({
    origin: z.string().min(1),
    addressRanges: z.array(z.string()),
    inForce: z.boolean(),
    updatedAt: z.string(),
    updatedBy: updatedBySchema,
  }).nullable(),
});

/** The section's view from the route's answer; null for one this client can't read (no section). */
export function readAppPrivateNetworkAccess(data: unknown): AppPrivateNetworkAccess | null {
  const parsed = viewSchema.safeParse(data);
  if (!parsed.success) return null;
  const { app, ineligibleReason, manifestOrigin, grant } = parsed.data;
  return {
    appName: app.name,
    ineligibleReason: ineligibleReason === null ? null : ineligibleReason === "disabled" ? "disabled" : "not_server_private",
    manifestOrigin,
    grant,
  };
}

/**
 * Where the section stands:
 * - `ineligible` / `no_manifest`: no grant, and none can be set (one line why);
 * - `off`: none yet, and one can be allowed;
 * - `allowed`: in force;
 * - `not_in_force`: one is in place but gives agents nothing (`staleReason`):
 *   shown so an owner or admin can remove it, or allow the new address.
 */
export type AppPrivateNetworkState = "ineligible" | "no_manifest" | "off" | "allowed" | "not_in_force";

export function appPrivateNetworkState(view: AppPrivateNetworkAccess): AppPrivateNetworkState {
  if (view.grant) return view.grant.inForce ? "allowed" : "not_in_force";
  if (view.ineligibleReason) return "ineligible";
  return view.manifestOrigin ? "off" : "no_manifest";
}

/** A new grant can be set now: the App may have one and has an origin to name. */
export function appPrivateNetworkCanAllow(view: AppPrivateNetworkAccess): boolean {
  return view.ineligibleReason === null && view.manifestOrigin !== null;
}

/** Why a grant in place gives agents nothing, in the order the server checks. */
export type AppPrivateNetworkStaleReason = "disabled" | "not_server_private" | "no_manifest" | "origin_moved";

export function appPrivateNetworkStaleReason(view: AppPrivateNetworkAccess): AppPrivateNetworkStaleReason {
  if (view.ineligibleReason) return view.ineligibleReason;
  return view.manifestOrigin ? "origin_moved" : "no_manifest";
}

/**
 * The ranges as typed in the field: one per line (commas and spaces also
 * split), blanks dropped, duplicates once. A shape check only, so an obvious
 * slip is said before anything is sent: whether each is `address/prefix` at
 * all, and how many. Whether a range is private-use, has host bits set and so
 * on is the server's to say (its words go under the field).
 */
export type TypedRanges =
  | { ok: true; ranges: string[] }
  | { ok: false; problem: "empty" }
  | { ok: false; problem: "too_many" }
  | { ok: false; problem: "not_a_range"; value: string };

export function readTypedRanges(text: string): TypedRanges {
  const ranges = [...new Set(text.split(/[\s,]+/u).map((part) => part.trim()).filter(Boolean))];
  if (ranges.length === 0) return { ok: false, problem: "empty" };
  if (ranges.length > PRIVATE_NETWORK_GRANT_MAX_RANGES) return { ok: false, problem: "too_many" };
  for (const value of ranges) {
    const result = parsePrivateNetworkRange(value);
    if (!result.ok && result.refusal === "not_a_range") return { ok: false, problem: "not_a_range", value };
  }
  return { ok: true, ranges };
}
