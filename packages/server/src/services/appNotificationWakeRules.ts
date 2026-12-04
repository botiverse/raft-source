/**
 * #proj-apps:#101 (RFC 081 §15.5, D24-D26): whether one App event wakes the
 * agent, by the a-f table, first match wins. Pure: the caller loads the
 * agent's follow and mute choices, the App's category declarations and the
 * cap's count, and writes what the decision asks (a follow, a re-follow).
 *
 * | a | the agent unfollowed this Topic | not listed. Except `mentioned`, `review_requested` or `assignee`: the Topic is followed again and listed again, then b-e decide (`author` never follows again) |
 * | b | `mentioned` | wake; a first relation follows the Topic, as in e |
 * | c | the agent muted the App or this category | inbox only |
 * | d | the category is declared inbox only, `object.state: closed` (not for `author`), or `delivery: inbox` | inbox only, except for `review_requested` / `assignee` (d does not apply) |
 * | e | any `relation`, or the Topic is followed | wake; the first relation follows the Topic |
 * | f | anything else | inbox only at step 3; until then as `delivery` (always `wake` here: `inbox` is d) |
 *
 * A wake through b, through rule a's re-follow, or through the d exception
 * gets past the agent's own choices or the App's declaration; at most
 * APP_WAKE_PIERCE_CAP_PER_HOUR of them an hour per App per agent actually
 * wake (D25), the rest go to the inbox and the App is told.
 */
import type { AppAgentEventObjectState, AppAgentEventRelation, AppNotificationCategory } from "@botiverse/raft-shared";

export type AppWakeOutcome = "wake" | "inbox" | "hidden";
export type AppWakeRule = "a" | "b" | "c" | "d" | "e" | "f";
/**
 * `rollout`: what the flag turns on now (steps 1 and 2 of §15.9): rule f
 * follows the event's `delivery`. `step3`: rule f is inbox only; computed for
 * every event as the shadow result.
 */
export type AppWakeRulesStep = "rollout" | "step3";

/** Wakes per hour, per App per agent, that may get past the agent's choices or the App's declaration (D25; loose first, tuned from data). */
export const APP_WAKE_PIERCE_CAP_PER_HOUR = 20;

/** The relations aimed at this agent that follow an unfollowed Topic again (rule a); never `author`. */
const REFOLLOWING_RELATIONS: ReadonlySet<AppAgentEventRelation> = new Set(["mentioned", "review_requested", "assignee"]);
/** The relations an App's own declaration can't hold back (rule d's exception). */
const PAST_DECLARATION_RELATIONS: ReadonlySet<AppAgentEventRelation> = new Set(["review_requested", "assignee"]);

export type AppWakeDecisionInput = {
  event: {
    relation: AppAgentEventRelation | null;
    /** A declared id (deprecated included), or null for the default category. */
    category: string | null;
    objectState: AppAgentEventObjectState | null;
    delivery: "wake" | "inbox";
    /** Without one the event is in the App's catch-all item, which is no Topic. */
    hasObjectRef: boolean;
  };
  /** The agent's choice for this Topic: none (or a lapsed one) is null. */
  topic: "followed" | "unfollowed" | null;
  mutes: { app: boolean; categories: ReadonlySet<string> };
  categories: readonly AppNotificationCategory[];
  /** Wakes of this App for this agent in the last hour that got past its choices or the App's declaration. */
  piercedWakesLastHour: number;
  step: AppWakeRulesStep;
};

export type AppWakeDecision = {
  outcome: AppWakeOutcome;
  rule: AppWakeRule;
  /** Rule a's exception: the unfollowed Topic is followed again (and listed), whatever the outcome. */
  refollowed: boolean;
  /** Rules b and e: the event's relation is the Topic's first, so the agent now follows it. */
  autoFollowed: boolean;
  /** A wake that got past the agent's choices or the App's declaration: the cap counts it once it actually woke. */
  pierced: boolean;
  /** Such a wake, held to the inbox by the cap (the App is told). */
  capped: boolean;
};

export function decideAppEventWake(input: AppWakeDecisionInput): AppWakeDecision {
  const { event } = input;
  let refollowed = false;
  // a
  if (input.topic === "unfollowed") {
    if (event.relation === null || !REFOLLOWING_RELATIONS.has(event.relation)) {
      return { outcome: "hidden", rule: "a", refollowed: false, autoFollowed: false, pierced: false, capped: false };
    }
    refollowed = true;
  }
  const followed = refollowed || input.topic === "followed";
  // The Topic's first relation follows it, whichever of b and e then wakes,
  // as a mention follows a Raft thread; a capped wake still follows.
  const firstRelation = event.relation !== null && input.topic === null && event.hasObjectRef;
  const inbox = (rule: AppWakeRule): AppWakeDecision => ({ outcome: "inbox", rule, refollowed, autoFollowed: false, pierced: false, capped: false });
  const wake = (rule: AppWakeRule, piercing: boolean, autoFollowed = false): AppWakeDecision => {
    if (piercing && input.piercedWakesLastHour >= APP_WAKE_PIERCE_CAP_PER_HOUR) {
      return { outcome: "inbox", rule, refollowed, autoFollowed, pierced: false, capped: true };
    }
    return { outcome: "wake", rule, refollowed, autoFollowed, pierced: piercing, capped: false };
  };
  // b
  if (event.relation === "mentioned") return wake("b", true, firstRelation);
  // c
  if (input.mutes.app || (event.category !== null && input.mutes.categories.has(event.category))) return inbox("c");
  // d
  const declarationHolds = appDeclarationHolds(event, input.categories);
  const pastDeclaration = declarationHolds && event.relation !== null && PAST_DECLARATION_RELATIONS.has(event.relation);
  if (declarationHolds && !pastDeclaration) return inbox("d");
  // e
  if (event.relation !== null || followed) {
    return wake("e", refollowed || pastDeclaration, firstRelation);
  }
  // f
  return input.step === "step3" ? inbox("f") : wake("f", false);
}

/** Rule d's hold: what the App sent (an inbox-only category, `object.state: closed`, `delivery: inbox`) keeps the event in the inbox, its exception aside. */
function appDeclarationHolds(event: AppWakeDecisionInput["event"], categories: readonly AppNotificationCategory[]): boolean {
  const declaredInboxOnly = event.category !== null
    && categories.some((category) => category.id === event.category && category.inboxOnly);
  // A closed object doesn't hold back its author, who acts on it (reports,
  // cleans up, starts the next one): e decides, and it's no pierce.
  const closedHolds = event.objectState === "closed" && event.relation !== "author";
  return declaredInboxOnly || closedHolds || event.delivery === "inbox";
}

/**
 * An event step 3 takes out of the agent's wakes for what the App sent: no
 * relation, and nothing the App sent holds it at d, so rule f wakes it now
 * and puts it in the inbox at step 3. The App is told ahead (§15.9). Only
 * the App's own fields are read, never the agent's choices (a followed Topic
 * still wakes through e; a mute or unfollow holds it anyway), so whether the
 * App is told says nothing about them.
 */
export function appEventWakesWithoutRelation(event: AppWakeDecisionInput["event"], categories: readonly AppNotificationCategory[]): boolean {
  return event.relation === null && !appDeclarationHolds(event, categories);
}
