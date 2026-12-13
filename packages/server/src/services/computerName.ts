/**
 * The one rule for a Computer's name (`machines.name`, `computers.name`).
 *
 * The name is free text, and Raft writes it into text agents read: system
 * notices, card results, agent-facing reads. A line break in it would let
 * whoever names a Computer add a line that reads as Raft's own (`Next: ...`),
 * and an invisible or direction-changing character would make one name look
 * like another. So a name is one line of visible text, at most
 * COMPUTER_NAME_MAX_LENGTH characters.
 *
 * - A name a person types (create, rename) that breaks the rule is refused
 *   (computerNameRefusal): Raft never silently changes what someone chose.
 * - A name a Computer reports for itself (an attach without an approval page,
 *   a device login's client name) is cleaned instead (sanitizeComputerName):
 *   there is no one to ask.
 * - Every write of `machines.name` (machineService) and `computers.name`
 *   (computerCredentialService, computerAdoptionService) checks it with
 *   assertComputerName, so a write path that forgets to clean or refuse fails
 *   instead of storing such a name.
 * - A rename that sends the name a Computer already has is not checked again
 *   (routes/servers.ts), so a name stored before this rule doesn't make a save
 *   of the description fail.
 *
 * Names stored before this rule are not rewritten; the places that print a
 * name into agent text fold it to one line as well. The rule itself (which
 * characters, how a name is cleaned) is oneLineName.ts, shared with the other
 * names Raft prints into agent text.
 */

import { oneLineNameRefusal, sanitizeOneLineName, type OneLineNameKind } from "./oneLineName";

export const COMPUTER_NAME_MAX_LENGTH = 64;

const COMPUTER_NAME: OneLineNameKind = { noun: "A Computer's name", maxLength: COMPUTER_NAME_MAX_LENGTH };

/**
 * Why a name a person typed can't be a Computer's name, as the sentence the
 * refusal shows; null when it can. Leading and trailing spaces are the
 * caller's to trim first.
 */
export function computerNameRefusal(name: string): string | null {
  return oneLineNameRefusal(name, COMPUTER_NAME);
}

/**
 * A name a client chose for itself, made to follow the rule
 * (sanitizeOneLineName): line breaks become spaces, hidden characters are
 * dropped, whitespace folds, cut to the maximum length. Null when nothing is
 * left.
 */
export function sanitizeComputerName(raw: string | null | undefined): string | null {
  return sanitizeOneLineName(raw, COMPUTER_NAME_MAX_LENGTH);
}

export class ComputerNameError extends Error {
  constructor(readonly reason: string) {
    super(`Computer name refused: ${reason}`);
    this.name = "ComputerNameError";
  }
}

/** The write-side guard (machineService): a name that breaks the rule is never stored. */
export function assertComputerName(name: string): void {
  const reason = computerNameRefusal(name);
  if (reason) throw new ComputerNameError(reason);
}
