// A generic system notice (shared systemNotice.ts: `actionMetadata.kind`
// "system-notice") in the reader's language: each line's template for the
// reader's display locale (else English) with its params filled in. The row
// carries its own translations, so there is no catalog here and no parsing of
// the English `content`, which stays the record for agents and older clients
// and is what a row shows when its metadata is absent, of another version, or
// unreadable (readSystemNotice returns null).
//
// Independent of the interim split of older bilingual migration rows (those
// rows have no metadata, and these rows have no second language).

import { useIntl } from "react-intl";
import type { ActionCardSpecEntityRef, SystemNoticeMetadata } from "@botiverse/raft-shared";
import type { TimeFormatOptions } from "../../utils/timeFormatting";
import { useEntityLookupFor } from "../actions/actionCardEntities";
import { systemNoticeText } from "./systemNoticeCopy";

/** The references a notice names, for useEntityLookupFor. */
function refsOf(notice: SystemNoticeMetadata): ActionCardSpecEntityRef[] {
  return notice.lines.flatMap((line) => Object.values(line.params ?? {}).flatMap((param) => (
    typeof param === "object" && "kind" in param ? [param] : []
  )));
}

/** The notice as a system row's text: references by the name the reader knows them by now, else the server's. */
export function SystemNoticeText({ notice, timeOptions }: { notice: SystemNoticeMetadata; timeOptions: TimeFormatOptions }) {
  const { locale } = useIntl();
  const lookup = useEntityLookupFor(refsOf(notice));
  return <>{systemNoticeText(notice, locale, timeOptions, (ref) => lookup(ref)?.name ?? ref.fallback)}</>;
}
