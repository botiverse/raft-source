import type { Server as SocketServer } from "socket.io";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import { servers } from "../db/schema";
import { getBoundedRedis } from "../redis";
import type { AgentOrchestrator } from "./agentOrchestrator";
import * as onboardingService from "./onboardingService";

/**
 * At most one owner-facts delivery per onboarding agent per window (#149). Each delivery wakes
 * the agent, so a Computer whose connection flaps would otherwise start a turn on the owner's
 * login every reconnect (prod 11-25: ~4.4k restarts on 97 machines in a few hours).
 */
export const OWNER_FACTS_COOLDOWN_SECONDS = 10 * 60;

export type OwnerFactsCooldown = {
  /** True when this caller may deliver now; marks the window as taken. */
  claim(agentId: string): Promise<boolean>;
  /** The delivery did not go (dropped or threw): free the window for the next wake. */
  release(agentId: string): Promise<void>;
};

const cooldownKey = (agentId: string) => `slock:onboarding-owner-facts-cooldown:${agentId}`;

const COOLDOWN_REDIS_TIMEOUT_MS = 500;

type CooldownRedis = Pick<NonNullable<ReturnType<typeof getBoundedRedis>>, "set" | "del">;

/**
 * Shared across replicas through Redis (SET NX EX, like the machine-connect throttles), on the
 * bounded client so a Redis outage fails fast instead of queueing. Without Redis, or when a
 * Redis command fails, the per-replica memory window decides: still at most one delivery per
 * window per replica, never unbounded.
 */
export function createOwnerFactsCooldown(options: {
  now?: () => number;
  redis?: () => CooldownRedis | null;
} = {}): OwnerFactsCooldown {
  const now = options.now ?? Date.now;
  const redis = options.redis ?? (() => getBoundedRedis(COOLDOWN_REDIS_TIMEOUT_MS));
  const memory = new Map<string, number>();
  const claimInMemory = (agentId: string) => {
    const nowMs = now();
    if ((memory.get(agentId) ?? 0) > nowMs) return false;
    memory.set(agentId, nowMs + OWNER_FACTS_COOLDOWN_SECONDS * 1000);
    if (memory.size > 10_000) {
      for (const [k, expiresAtMs] of memory) if (expiresAtMs <= nowMs) memory.delete(k);
    }
    return true;
  };
  return {
    async claim(agentId) {
      const client = redis();
      if (client) {
        try {
          return (await client.set(cooldownKey(agentId), "1", "EX", OWNER_FACTS_COOLDOWN_SECONDS, "NX")) === "OK";
        } catch {
          // Fall through to this replica's own window.
        }
      }
      return claimInMemory(agentId);
    },
    async release(agentId) {
      memory.delete(agentId);
      try {
        await redis()?.del(cooldownKey(agentId));
      } catch {
        // It expires on its own.
      }
    },
  };
}

/**
 * Brief Cindy when her COMPUTER comes back — because she herself never wakes up.
 *
 * The briefing (who the owner is, what they answered in the survey, "do not repeat the
 * opener") is a transient delivery: sent to an agent whose machine is dark it is dropped, not
 * queued. `onboardingService` knows that and declines to send, leaving the work to "the next
 * activation" — a retry wired to four HTTP routes. Turn the computer on the next morning and
 * none of those routes is touched, so Cindy came up having never been told anything, and the
 * only cure was for the user to guess that pressing Start would fix it.
 *
 * The obvious hook is "the agent became active". It is a trap, and I fell in it twice.
 * Switching a computer off does NOT set its agents inactive: the row reads `active` while the
 * machine is dark and `active` when it returns. So there is no inactive→active EDGE to catch —
 * and, as the second attempt proved in a live run, no level either: no agent lifecycle event
 * is emitted at all. From the server's point of view Cindy has no wake-up. Both times the unit
 * tests agreed with me, because both times I had fabricated the event by hand.
 *
 * What DOES happen — observed in a live run, with a probe, BEFORE this was written: the daemon
 * reconnects, `registerMachine` marks the machine online, and `machine:online` is emitted.
 * That is the real "the computer came back" moment, and it is the only one.
 *
 * But `machine:online` fires at the handshake, before the daemon's `ready` is checked against
 * the Computer version floor. A below-floor daemon was handed the owner facts, started Cindy,
 * was refused at `ready` and reconnected after the refusal window, over and over (#149). So
 * this listens to `machine:ready-accepted`: the first `ready` of a connection that passed the
 * floor. A refused Computer gets nothing, and an accepted one gets the facts at most once per
 * `OWNER_FACTS_COOLDOWN_SECONDS` per agent, however often it reconnects.
 *
 * Idempotent by construction: `triggerOwnerOnboardingOnAgentActivation` no-ops once the ledger
 * is recorded, and the visible opener messages are keyed by `agentSendKey`, so a replay is
 * invisible to the human. Idempotence belongs to the trigger, which knows what "already done"
 * means — it was never this listener's to guess at.
 */
export function startOnboardingBriefingOnActivation(deps: {
  io: SocketServer;
  orchestrator: AgentOrchestrator;
  /** Injectable for tests; defaults to the real trigger. */
  trigger?: typeof onboardingService.triggerOwnerOnboardingOnAgentActivation;
  /** Injectable for tests; defaults to the real one. */
  deliverOwnerFacts?: typeof onboardingService.deliverOwnerFactsContext;
  /** Injectable for tests; defaults to a Redis-backed one (memory without Redis). */
  ownerFactsCooldown?: OwnerFactsCooldown;
  onError?: (error: unknown, serverId: string) => void;
}): () => void {
  const cooldown = deps.ownerFactsCooldown ?? createOwnerFactsCooldown();
  const trigger = deps.trigger ?? onboardingService.triggerOwnerOnboardingOnAgentActivation;
  const deliverOwnerFacts = deps.deliverOwnerFacts ?? onboardingService.deliverOwnerFactsContext;
  const onError = deps.onError ?? ((error: unknown, serverId: string) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Onboarding] Briefing retry failed for server ${serverId}: ${message}`);
  });

  const listener = (event: { machineId: string; serverId: string }) => {
    void (async () => {
      try {
        // Only this server's official onboarding agent (Cindy, not the greeter) is owed a
        // briefing. Read it fresh from the row:
        // this runs on reconnect, which is precisely when a cache is least likely to have
        // caught up with reality.
        const [server] = await getDb()
          .select({ officialOnboardingAgentId: servers.officialOnboardingAgentId })
          .from(servers)
          .where(and(eq(servers.id, event.serverId), isNull(servers.deletedAt)));
        if (!server?.officialOnboardingAgentId) return;

        // Who she is working for, EVERY time she comes back. Not once.
        //
        // The opener is a message: sent once, lives in history. The owner facts are context:
        // a session starts with them or it does not have them. We used to hand them over
        // exactly once, inside the transient wake that also produced the opener — so the
        // session the user actually talks to had never heard of them, and a fully onboarded
        // Cindy answered "you never told me" when asked what the survey said. She was right.
        //
        // Deliberately before the opener trigger and deliberately not gated on it: a server
        // that finished onboarding weeks ago still needs its Cindy to know who she works for
        // when her laptop wakes up.
        //
        // "Every time" is every session, not every socket: within the cooldown the session she
        // was given them in is the one still running, and a flapping connection must not wake
        // her again for it. A delivery that did not go frees the window for the next wake.
        const agentId = server.officialOnboardingAgentId;
        if (await cooldown.claim(agentId)) {
          let delivered = false;
          try {
            delivered = await deliverOwnerFacts(deps.orchestrator, event.serverId, agentId);
          } finally {
            if (!delivered) await cooldown.release(agentId);
          }
        }

        await trigger(deps.io, deps.orchestrator, event.serverId, server.officialOnboardingAgentId);
      } catch (error) {
        // This runs on every accepted machine ready in the system. It must never be the reason one
        // fails to come back.
        onError(error, event.serverId);
      }
    })();
  };

  deps.orchestrator.on("machine:ready-accepted", listener);
  return () => {
    deps.orchestrator.off("machine:ready-accepted", listener);
  };
}
