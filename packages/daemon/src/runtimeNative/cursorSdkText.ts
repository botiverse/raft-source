// Every sentence a person sees about setting up the Cursor SDK on a Linux
// single-file Computer (cursorSdk.ts), in one place for review. Rules (#116):
// say what is happening (Cursor is being set up on this Computer, first time
// only), that nothing is lost, that nothing needs doing and it resumes by
// itself; on a failure name what failed and give exactly one action; never
// ask for a retry while the setup runs. Reason codes reach these texts only
// through the closed table below, never as free text.
import type { CursorSdkFailure, CursorSdkHostRefusal } from "./cursorSdk";

/**
 * A macOS or Windows host (the installer refuses before any download): Raft
 * Code's Cursor entry on such a single-file Computer, and the daemon's log.
 */
export const CURSOR_SDK_UNSUPPORTED_PLATFORM_TEXT = "Cursor runs through the Cursor CLI on macOS and Windows; nothing to set up.";

/** Linux on a processor the SDK has no build for. */
export const CURSOR_SDK_UNSUPPORTED_TARGET_TEXT = "The Cursor SDK has no build for this Computer's processor (it runs on x64 and arm64 Linux). Cursor agents here use the Cursor CLI.";

/** A Computer build whose Node is older than the SDK needs (a single-file Computer bundles its own Node). */
export const CURSOR_SDK_NODE_TOO_OLD_TEXT = "The Cursor SDK needs a newer Computer version than this one. Update this Computer to use the SDK; until then Cursor agents here use the Cursor CLI.";

/** Why this host never installs the SDK, in a person's words. */
export function cursorSdkRefusalText(refusal: CursorSdkHostRefusal): string {
  if (refusal === "unsupported_platform") return CURSOR_SDK_UNSUPPORTED_PLATFORM_TEXT;
  if (refusal === "unsupported_target") return CURSOR_SDK_UNSUPPORTED_TARGET_TEXT;
  return CURSOR_SDK_NODE_TOO_OLD_TEXT;
}

/** A Cursor agent started while the SDK is being set up: its session is the SDK's, or there is no Cursor CLI to run it (failHere, cursor_sdk_installing). */
export const CURSOR_SDK_INSTALLING_AGENT_TEXT = "Cursor is being set up on this Computer (first time only). Nothing is lost: messages wait, and any Cursor session this agent already has is kept. Nothing to do: the agent continues by itself when the setup finishes.";

/** What failed, by the installer's closed step and reason. Unknown codes read as the generic clause. */
export function cursorSdkFailureClause(failure: { step: string; reason: string; requiredFreeMb?: number }): string {
  if (failure.step === "space" || failure.reason === "no_space" || failure.reason === "ENOSPC") {
    return failure.requiredFreeMb !== undefined
      ? `there isn't enough free disk space (Cursor needs about ${failure.requiredFreeMb} MB)`
      : "there isn't enough free disk space";
  }
  if (failure.step === "start") return "Cursor's files on this Computer couldn't be loaded";
  if (failure.step === "download") return "the download from the npm registry didn't complete; check this Computer's network";
  if (failure.step === "verify_download" || failure.step === "unpack" || failure.step === "verify_files") return "the downloaded files didn't match what Raft expects";
  if (failure.step === "verify_installed") return "Cursor's files on this Computer were changed or removed";
  return "Raft couldn't write Cursor's files on this Computer";
}

function minutesUntil(at: number | undefined, now: number): number {
  return Math.max(1, Math.ceil(((at ?? now) - now) / 60_000));
}

/** "about a minute", "about 7 minutes" (Sage: never "about 1 minutes"). */
function aboutMinutes(minutes: number): string {
  return minutes === 1 ? "about a minute" : `about ${minutes} minutes`;
}

/** The one action: the web's Restart on the Computer's page restarts the Computer service, which ends the backoff. */
const RESTART_ACTION = "use Restart on this Computer's page in Raft (its agents restart too)";

/** When the setup runs again, and the one action. */
function retrySentence(failure: CursorSdkFailure, now: number): string {
  return failure.retries
    ? `Raft tries again by itself in ${aboutMinutes(minutesUntil(failure.retryAt, now))}, when this agent next starts. To try now, ${RESTART_ACTION}.`
    : `Raft won't try again by itself. To try again, ${RESTART_ACTION}.`;
}

/** A Cursor agent started after the setup failed (its session is the SDK's, or no Cursor CLI) (failHere, cursor_sdk_install_failed / cursor_sdk_start_failed). */
export function cursorSdkFailedAgentText(failure: CursorSdkFailure, now: number = Date.now()): string {
  return `Cursor couldn't be set up on this Computer: ${cursorSdkFailureClause(failure)}. Nothing is lost: messages wait, and any Cursor session this agent already has is kept. ${retrySentence(failure, now)}`;
}

