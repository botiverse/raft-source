import type { MemberAttachedComputer, MemberRemovalImpact } from "@botiverse/raft-shared";
import { useEffect, useState } from "react";
import api from "../../api/client";
import { getApiErrorResponse } from "../../utils/apiErrorResponse";

/**
 * What removing a member, or leaving, takes offline (#13527: every Computer
 * the person attached to the server is revoked; the agents on them stay
 * assigned but go offline), read from the server's removal-impact route when
 * the confirmation opens.
 */
export type MemberRemovalImpactState =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "ready"; impact: MemberRemovalImpact }
  | { kind: "failed" };

/** A read that hangs must not hold the confirm back: after this it counts as failed. */
const IMPACT_READ_TIMEOUT_MS = 10_000;

/**
 * `memberId` null: nothing to read (a Guest leaving attaches no Computers, and
 * the route refuses a Guest asking about itself). A new `revision` reads it
 * again (refreshesOnMemberHasComputer).
 */
export function useMemberRemovalImpact(serverId: string | undefined, memberId: string | null | undefined, revision = 0): MemberRemovalImpactState {
  // The read's path, or why there is none: null asks nothing, "" can't ask.
  const path = memberId === null ? null : serverId && memberId ? `/servers/${serverId}/members/${memberId}/removal-impact` : "";
  const key = `${path}#${revision}`;
  const [answer, setAnswer] = useState<{ key: string; state: MemberRemovalImpactState } | null>(null);
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api.get<MemberRemovalImpact>(path, { timeout: IMPACT_READ_TIMEOUT_MS })
      .then(({ data }) => {
        if (!cancelled) setAnswer({ key, state: { kind: "ready", impact: data } });
      })
      .catch(() => {
        if (!cancelled) setAnswer({ key, state: { kind: "failed" } });
      });
    return () => { cancelled = true; };
  }, [path, key]);
  if (path === null) return { kind: "none" };
  if (path === "") return { kind: "failed" };
  return answer?.key === key ? answer.state : { kind: "loading" };
}

/**
 * A leave or removal refused with 409 `member_has_computer` (REFUSAL_CODES):
 * the Computers in the way changed since the dialog read them, so it reads
 * them again (`reload`, a new revision) while the dialog shows the refusal.
 * Rethrows every error for the dialog to show.
 */
export function refreshesOnMemberHasComputer(err: unknown, reload: () => void): never {
  if (getApiErrorResponse(err)?.code === "member_has_computer") reload();
  throw err;
}

/** Leaving or removing is refused while the person is the Attached by of a live Computer here (409 `member_has_computer`): those Computers. */
export function removalBlockedByComputers(state: MemberRemovalImpactState): MemberAttachedComputer[] {
  return state.kind === "ready" && state.impact.blocking ? state.impact.attachedComputers : [];
}
