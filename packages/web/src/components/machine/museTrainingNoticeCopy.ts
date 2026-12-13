import type { MessageId } from "../../i18n/messages/en";

/**
 * Meta Muse Code training notice (#oar-raft:#102).
 *
 * Always shown whenever Muse Code is selected, configured, signed in, or
 * inspected on a Computer card. `trainingOptIn` from OAR reflects only the
 * local machine's Contributor mode setting (`MUSE_CONTRIBUTOR_MODE` /
 * `settings.json`), never Meta's cloud account setting — so it MUST NEVER hide
 * this notice. When `trainingOptIn === false`, only append the local-off note.
 */
export function museTrainingNoticeMessageId(trainingOptIn?: boolean): MessageId {
  return trainingOptIn === false
    ? "runtime.muse.trainingNoticeLocalOff"
    : "runtime.muse.trainingNotice";
}
