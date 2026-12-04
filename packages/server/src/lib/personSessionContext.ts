/**
 * Whether the request this code runs in is a person's own full sign-in
 * (#wg-rbac:#133): their own `full` session, not their personal assistant
 * acting as them (`assistant_as_owner`), not a device login's session, and not
 * a confirmed action card's dispatched request (ownerDispatchContext). Set by
 * requireAuth for the rest of the request; absent everywhere else (agent and
 * App credentials, machine and Computer keys, OAuth tokens, attachment links,
 * background jobs and services called directly), which therefore read as "not
 * a person's own full session".
 *
 * Read by one permission rule only: a person's host authority in a joint
 * channel follows them to another server's copy only on their own full
 * session (lib/channelActorPermissions resolveChannelActorContextsMany).
 * Anything narrower acting for the person gets nothing new there.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ownerDispatchRequestId } from "../services/ownerDispatchContext";

type PersonSession = { userId: string | null; full: boolean };

const store = new AsyncLocalStorage<PersonSession>();

/** A request that is not a person's own full session (also overrides an outer one). */
export const NOT_A_PERSONS_OWN_SESSION: PersonSession = Object.freeze({ userId: null, full: false });

/** Runs `fn` (the rest of a request) with the session it authenticated as. */
export function runWithPersonSession<T>(session: PersonSession, fn: () => T): T {
  return store.run(session, fn);
}

/** The person whose own full session this code runs in, or null. */
export function personsOwnFullSessionUserId(): string | null {
  const session = store.getStore();
  if (!session?.full || !session.userId) return null;
  // A confirmed card's dispatch runs inside the confirming request: it acts
  // for the person, it is not them signing in.
  if (ownerDispatchRequestId() !== null) return null;
  return session.userId;
}
