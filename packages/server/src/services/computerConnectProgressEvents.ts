// `computer_connect_progress` (Nova, 2026-11-28, #raft-botiverse-user-analytics:#38):
// how far a Computer's one-time attach approval (a `computer_attach`
// device-login grant) got: requested → request_viewed → sign_in_completed (or
// denied) → attached. A server fact: best effort, never throws, never changes or delays
// the answer. Every row goes through recordServerProductEvent, so the
// workspace switch and the person's "Share usage data" choice apply as for
// any server event; `requested` has no person or server yet (nobody has
// signed in), so it is a count only.

import type { Application } from "express";
import { eq } from "drizzle-orm";
import {
  asServerId,
  type ComputerConnectElapsedBucket,
  type ComputerConnectStage,
  type ComputerConnectVia,
} from "@botiverse/raft-shared";
import { getDb } from "../db/index";
import { deviceAuthorizations, deviceLoginGrants } from "../db/schema";
import { getProductEventSink } from "./productEventIngest";
import { firstSeenToday, recordServerProductEvent } from "./serverProductEvents";

/** What asked, from the authorization's (sanitized) client name: the two names Raft's own clients send. */
export function computerConnectVia(clientName: string | null | undefined): ComputerConnectVia {
  if (clientName === "raft-computer") return "cli";
  if (clientName === "Raft Desktop") return "desktop";
  return "unknown";
}

/** Time from the request to a later stage, as the event's coarse bucket. */
export function computerConnectElapsedBucket(ms: number): ComputerConnectElapsedBucket {
  if (ms < 30_000) return "under_30s";
  if (ms < 2 * 60_000) return "30s_2m";
  if (ms < 5 * 60_000) return "2m_5m";
  if (ms < 10 * 60_000) return "5m_10m";
  return "over_10m";
}

function record(app: Application, input: {
  stage: ComputerConnectStage;
  via: ComputerConnectVia;
  userId: string | null;
  serverId: string | null;
  requestedAt?: Date;
  now?: number;
}): void {
  try {
    const now = input.now ?? Date.now();
    void recordServerProductEvent(getProductEventSink(app), {
      event: "computer_connect_progress",
      userId: input.userId,
      serverId: input.serverId === null ? null : asServerId(input.serverId),
      properties: {
        stage: input.stage,
        via: input.via,
        ...(input.requestedAt ? { since_requested: computerConnectElapsedBucket(now - input.requestedAt.getTime()) } : {}),
      },
      now,
    });
  } catch (err) {
    console.warn("[product-events] computer_connect_progress not recorded:", err instanceof Error ? err.name : "unknown");
  }
}

/** authorize wrote a `computer_attach` grant: the Computer asked. Nobody has signed in, so no person and no server. */
export function recordComputerConnectRequested(app: Application, clientName: string | null): void {
  record(app, { stage: "requested", via: computerConnectVia(clientName), userId: null, serverId: null });
}

/**
 * describe showed a pending `computer_attach` request to a signed-in person
 * (the device page after the code or the loopback link, or Add Computer's code
 * field): they reached the confirm screen. At most once per authorization: the
 * page describes again on a reload, a retyped code or a second tab, so the
 * first describe takes a once-a-day key (firstSeenToday: Redis and this
 * process; the request lives 10 minutes, the key 26 hours). The key holds the
 * grant's row id (one grant per authorization) and lives only there, never in
 * the event.
 */
export function recordComputerConnectRequestViewed(app: Application, input: {
  grantId: string;
  userId: string;
  clientName: string | null;
  requestedAt: Date;
}): void {
  const now = Date.now();
  void (async () => {
    try {
      if (!await firstSeenToday(`computer-connect-request-viewed:${input.grantId}`, now)) return;
      record(app, {
        stage: "request_viewed",
        via: computerConnectVia(input.clientName),
        userId: input.userId,
        serverId: null,
        requestedAt: input.requestedAt,
        now,
      });
    } catch (err) {
      console.warn("[product-events] computer_connect_progress not recorded:", err instanceof Error ? err.name : "unknown");
    }
  })();
}

/**
 * approve (the device page, Raft Desktop, or an Add Computer window's pairing)
 * resolved a `computer_attach` grant: approved for the server picked, or
 * denied (no server was picked).
 */
export function recordComputerConnectResolved(app: Application, input: {
  approve: boolean;
  userId: string;
  serverId: string | null;
  clientName: string | null;
  requestedAt: Date;
}): void {
  record(app, {
    stage: input.approve ? "sign_in_completed" : "denied",
    via: computerConnectVia(input.clientName),
    userId: input.userId,
    serverId: input.approve ? input.serverId : null,
    requestedAt: input.requestedAt,
  });
}

/** POST /api/computer/attach used a grant's attach token: the Computer is attached to the grant's server. */
export function recordComputerConnectAttached(app: Application, input: { grantId: string; userId: string; serverId: string }): void {
  const now = Date.now();
  void (async () => {
    try {
      const [row] = await getDb()
        .select({ clientName: deviceAuthorizations.clientName, requestedAt: deviceAuthorizations.createdAt })
        .from(deviceLoginGrants)
        .innerJoin(deviceAuthorizations, eq(deviceAuthorizations.id, deviceLoginGrants.deviceAuthorizationId))
        .where(eq(deviceLoginGrants.id, input.grantId))
        .limit(1);
      if (!row) return;
      record(app, {
        stage: "attached",
        via: computerConnectVia(row.clientName),
        userId: input.userId,
        serverId: input.serverId,
        requestedAt: row.requestedAt,
        now,
      });
    } catch (err) {
      console.warn("[product-events] computer_connect_progress not recorded:", err instanceof Error ? err.name : "unknown");
    }
  })();
}
