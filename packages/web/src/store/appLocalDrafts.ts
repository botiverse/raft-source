// What an app's own local drafts and device memories take from core, and nothing else: the
// storage-key prefix core owns (so a sign-out removes an app's drafts even when the app's code
// never loaded), the sign-out hook, whether the stored session is still that person's, and the
// shared fail-open localStorage helpers (userLocalStore.ts). An app imports these only through
// here (scripts/ci/check-app-module-boundaries.ts).
export { ARTIFACT_COMMENT_DRAFTS_STORAGE_KEY_PREFIX, onDraftsForgotten, storedSessionBelongsTo } from "./draftStorage";
export {
  localStorageOrNull,
  pruneTimedEntries,
  removeLocalStorageKeysMatching,
  userLocalStorageKey,
} from "./userLocalStore";
