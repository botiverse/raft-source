import { create } from "zustand";
import { checkSuggestedVersion, parseSuggestedVersions } from "@botiverse/oar/suggested-versions";
import type { SuggestedVersionAdvice, SuggestedVersionsManifest } from "@botiverse/oar/suggested-versions";

/**
 * OAR's suggested CLI versions as the server last served them
 * (`suggestedRuntimeVersions` on the machine list; docs/contracts/suggested-runtime-versions.md).
 * Null: the server sent none (flag off, older server, nothing read yet) and the
 * hint uses the manifest bundled in @botiverse/oar. A store of its own, not
 * machineStore's, so the runtime form can read it without loading machineStore.
 */
interface ServedSuggestedVersionsState {
  manifest: SuggestedVersionsManifest | null;
}

export const useServedSuggestedVersions = create<ServedSuggestedVersionsState>(() => ({ manifest: null }));

/** Keeps the served manifest when OAR's parser accepts it, else forgets it (bundled again). */
export function setServedSuggestedVersions(raw: unknown): void {
  const manifest = raw == null ? null : parseSuggestedVersions(raw);
  useServedSuggestedVersions.setState({ manifest });
}

/**
 * Advice for an OAR runtime id from the higher of two floors: the served
 * manifest's entry and this web's bundled one. A served entry lower than the
 * bundled one (a web deployed with a newer OAR than its server) is ignored, so
 * the hint never drops below what this build already knows; the served reason
 * is used only with its own version.
 */
export function checkSuggestedVersionWithServed(
  oarRuntimeId: string,
  installedVersion: string,
  served: SuggestedVersionsManifest | null | undefined,
): SuggestedVersionAdvice | null {
  const servedEntry = served && Object.hasOwn(served.runtimes, oarRuntimeId) ? served.runtimes[oarRuntimeId] : undefined;
  // Advice for "installed = the served version" against the bundled floor: the served one is lower.
  const servedWins = servedEntry !== undefined && checkSuggestedVersion(oarRuntimeId, servedEntry.version) === null;
  return checkSuggestedVersion(oarRuntimeId, installedVersion, servedWins ? served ?? undefined : undefined);
}
