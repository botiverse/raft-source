// A member's own look in a server (theme, decorations), as
// `PATCH /api/servers/:id/appearance-settings` (routes/servers.ts) and the
// personal assistant's `PATCH /internal/agent-api/assistant/owner-settings`
// accept it: the same checks, the same messages, the same socket event.
import { isRaftThemeId, RAFT_THEME_IDS, type RaftThemeId } from "@botiverse/raft-shared";
import type { Server as SocketServer } from "socket.io";
import type { RefusalInput } from "./refusal";

export type MemberAppearanceInput = { theme?: RaftThemeId; themeDecor?: boolean };

/** 400 for a theme Raft doesn't have; both routes answer it. */
export const INVALID_THEME_REFUSAL: RefusalInput = {
  code: "invalid_theme",
  error: `Raft doesn't have that theme. Choose one of: ${RAFT_THEME_IDS.join(", ")}.`,
};

/** 400 for decorations that aren't true or false; both routes answer it. */
export const THEME_DECOR_INVALID_REFUSAL: RefusalInput = {
  code: "theme_decor_invalid",
  error: "Raft couldn't read whether to show the frame's pixel art. Send true or false.",
};

/**
 * Checks a theme and/or themeDecor from a request body (either may be absent).
 * A Pro theme is accepted on any plan: the server keeps it, and
 * effectiveRaftTheme shows it as Raft Yellow on Free.
 */
export function parseMemberAppearanceInput(rawTheme: unknown, rawDecor: unknown):
  { ok: true; input: MemberAppearanceInput } | { ok: false; refusal: RefusalInput } {
  if (rawTheme !== undefined && !isRaftThemeId(rawTheme)) return { ok: false, refusal: INVALID_THEME_REFUSAL };
  if (rawDecor !== undefined && typeof rawDecor !== "boolean") return { ok: false, refusal: THEME_DECOR_INVALID_REFUSAL };
  return {
    ok: true,
    input: {
      ...(rawTheme !== undefined ? { theme: rawTheme as RaftThemeId } : {}),
      ...(rawDecor !== undefined ? { themeDecor: rawDecor as boolean } : {}),
    },
  };
}

/** The member's other tabs and devices follow without a reload. */
export function emitMemberAppearanceUpdated(
  io: SocketServer | undefined,
  userId: string,
  serverId: string,
  appearance: { theme: RaftThemeId | null; themeDecor: boolean },
): void {
  io?.to(`user:${userId}`).emit("appearance:updated", { serverId, ...appearance });
}
