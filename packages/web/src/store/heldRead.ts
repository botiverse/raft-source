/**
 * Fetch-at-click (#triage:8c0d2318): a read sent at the click that opens a
 * view, held for the view's own loader to take instead of sending the same
 * read again. Network only: the loader applies the answer, with every store
 * side effect, when the view mounts, as before.
 *
 * One read per slot, taken once; keyed by the request (URL and params), who
 * it is read for and the server epoch, so another person's or another
 * server's read is never taken. In flight it can be joined for HOLD_MS; once
 * answered, only for ANSWER_HOLD_MS: an older answer could undo an edit,
 * reaction or delete made since, so the view reads again. A read that
 * failed is held the same way: its view reports that failure, as it would
 * its own read's, without reading again. A new send of the same read (the
 * thread or conversation opened again) does not reuse a failure: it reads
 * afresh.
 */
import type { AxiosResponse } from "axios";
import api from "../api/client";
import { captureReceiverPrivateIngressContext } from "./receiverPrivateIngress";
import type { ReceiverPrivateIngressContext } from "./receiverPrivateIngress";
import { useServerStore } from "./serverStore";

export interface HeldReadRequest {
  url: string;
  config?: { params?: Record<string, unknown>; headers?: Record<string, string> };
}

// The answer is typed as its loader types its own api.get answer.
type Answer = AxiosResponse;

export interface TakenRead {
  request: Promise<Answer>;
  /** Who it was read for: the loader drops an answer read for someone else. */
  ingressContext: ReceiverPrivateIngressContext;
  /** What the sender noted at the send (a conversation's newest seq then). */
  seqAtSend: number;
}

interface Held extends TakenRead {
  key: string;
  sentAt: number;
  answeredAt: number | null;
  failed: boolean;
  /** Sent on intent (a mouse resting on a sidebar row), not by a click: joined only while in flight. */
  intent: boolean;
  /** Sent by the idle prefetch of unread conversations (navigation/idleUnreadPrefetch.ts), an intent read too. */
  idle: boolean;
}

/** A read in flight its view has not joined by then is not joined. */
const HOLD_MS = 10_000;
/** An answered read its view has not taken by then is not taken: it may miss changes made since. */
const ANSWER_HOLD_MS = 2_000;

let clock: () => number = () => Date.now();

function usable(entry: Held): boolean {
  const now = clock();
  if (entry.answeredAt === null) return now - entry.sentAt < HOLD_MS;
  // An intent read can be answered long before the click: updates to its rows meanwhile are not in it (no bucket
  // holds them), so once answered it is not taken and the click reads afresh.
  return !entry.intent && now - entry.answeredAt < ANSWER_HOLD_MS;
}

function takenOf(entry: Held): TakenRead {
  return { request: entry.request, ingressContext: entry.ingressContext, seqAtSend: entry.seqAtSend };
}

// Not the headers: a prefetch's marker (X-Raft-Prefetch) leaves its read joinable by the click.
function readKey(request: HeldReadRequest, userId: string | null): string {
  return `${useServerStore.getState().serverEpoch}|${userId ?? ""}|${request.url}|${JSON.stringify(request.config?.params ?? null)}`;
}

/** An intent read still in flight: how long ago it went out and its answer. */
export interface HeldIntentRead {
  ageMs: number;
  answer: Promise<unknown>;
  /** Sent by the idle prefetch, not a hover. */
  idle: boolean;
}

export interface HeldReadSlot {
  /**
   * `intent`: sent before any click (fetch-on-intent); a click's send of the same read joins it only while in flight.
   * `idle`: an intent read sent by the idle prefetch. Returns the read the slot now holds for this request (the one
   * joined or the one sent), or null when none was sent.
   */
  send(request: HeldReadRequest, userId: string | null, seqAtSend?: number, intent?: boolean, idle?: boolean): TakenRead | null;
  /** Whether the slot holds any read in flight (a new send would replace it). */
  busy(): boolean;
  take(request: HeldReadRequest, userId: string | null): TakenRead | null;
  /** As take, only while it is unanswered: an answer already in may predate changes made since (it is dropped). */
  takeInFlight(request: HeldReadRequest, userId: string | null): TakenRead | null;
  /** The intent read the slot holds for this request, while it is in flight; null otherwise. */
  intentInFlight(request: HeldReadRequest, userId: string | null): HeldIntentRead | null;
  reset(): void;
}

export function createHeldRead(): HeldReadSlot {
  let held: Held | null = null;
  return {
    send(request, userId, seqAtSend = 0, intent = false, idle = false) {
      try {
        const key = readKey(request, userId);
        if (held?.key === key && !held.failed) {
          if (usable(held)) {
            // The click joins a hover's read still in flight: its answer now comes after the click, as fresh as the
            // click's own read would be, so the view takes it whenever it lands.
            if (!intent) held.intent = false;
            return takenOf(held);
          }
          // Another rest on the same row soon after its read answered: not sent again (the click will read anyway).
          if (intent && held.intent && held.answeredAt !== null && clock() - held.answeredAt < ANSWER_HOLD_MS) return null;
        }
        const ingressContext = captureReceiverPrivateIngressContext(userId);
        const sent = api.get(request.url, request.config);
        const entry: Held = { key, request: sent, ingressContext, seqAtSend, sentAt: clock(), answeredAt: null, failed: false, intent, idle: intent && idle };
        // Its failure is its taker's to report (and not an unhandled rejection).
        sent.then(() => {
          entry.answeredAt = clock();
        }, () => {
          entry.answeredAt = clock();
          entry.failed = true;
        });
        held = entry;
        return takenOf(entry);
      } catch {
        held = null;
        return null;
      }
    },
    busy() {
      return !!held && !held.failed && held.answeredAt === null && usable(held);
    },
    take(request, userId) {
      const entry = held;
      if (!entry || entry.key !== readKey(request, userId)) return null;
      held = null;
      if (!usable(entry)) return null;
      return { request: entry.request, ingressContext: entry.ingressContext, seqAtSend: entry.seqAtSend };
    },
    takeInFlight(request, userId) {
      const entry = held;
      if (!entry || entry.key !== readKey(request, userId)) return null;
      held = null;
      if (entry.answeredAt !== null || !usable(entry)) return null;
      return { request: entry.request, ingressContext: entry.ingressContext, seqAtSend: entry.seqAtSend };
    },
    intentInFlight(request, userId) {
      const entry = held;
      if (!entry || !entry.intent || entry.answeredAt !== null || !usable(entry) || entry.key !== readKey(request, userId)) return null;
      return { ageMs: clock() - entry.sentAt, answer: entry.request, idle: entry.idle };
    },
    reset() {
      held = null;
    },
  };
}

export function __setHeldReadClockForTest(next?: () => number): void {
  clock = next ?? (() => Date.now());
}
