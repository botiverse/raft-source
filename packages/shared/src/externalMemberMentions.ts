/**
 * How a Slack or Feishu member (an IM member of a bridged channel) is written
 * in a Raft message body, and how a body written by a Raft member or agent
 * names one (design #botiverse-raft-IM-bridge:#82, yezizp / Tenny / Warden in
 * #botiverse-raft-im-bridge:c675d495).
 *
 * - `@名字` when the name reads as one Raft mention (RAFT_REF_USER_NAME_PATTERN)
 *   and looks like no Raft account of the server (imNameCollisionKeys): the
 *   same text a Raft mention has.
 * - `@名字（Slack）` / `@名字（飞书）` otherwise: a name that collides with a
 *   Raft account, or looks like one (TR39 confusable skeleton, case, invisible
 *   characters), or that a Raft mention would end early (a space, a `.`). The
 *   marker shows the source and ends the name.
 *
 * Bare `@名字` always means the Raft account when one has (or looks like it
 * has) that name: an IM member can't take a Raft account's mention by renaming
 * itself. Each mention that reaches an IM member is stored with the member's
 * IM id and where it is written; what renders it later (the IM send, the Raft
 * chip) reads that and never looks a name up again.
 */
import { normalizeAgentExternalSenderDisplayName } from "./agentMessageText";
import { handleConfusableKeys, type HandleConfusableKeys } from "./handleSkeleton";
import { markdownStructure, visitOutsideRanges } from "./markdownRanges";
import { RAFT_REF_USER_NAME_PATTERN } from "./raftRefs";

export type ImMemberMentionProvider = "slack" | "feishu";

/** At most this many distinct IM members become mentions in one message; the rest stay text. */
export const IM_MEMBER_MENTIONS_PER_MESSAGE_MAX = 10;

const PROVIDER_MARKERS: Record<ImMemberMentionProvider, string> = { slack: "Slack", feishu: "飞书" };
// What a written marker may say, per provider: the marker Raft writes, and the provider's own name.
const MARKER_PROVIDERS = new Map<string, ImMemberMentionProvider>([
  ["slack", "slack"],
  ["飞书", "feishu"],
  ["feishu", "feishu"],
  ["lark", "feishu"],
]);

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// A CommonMark backslash escape: `\` before ASCII punctuation.
const MARKDOWN_ESCAPE = /\\([!-/:-@[-`{-~])/gu;
const WHOLE_RAFT_NAME = new RegExp(`^${RAFT_REF_USER_NAME_PATTERN}$`, "u");

/**
 * Names that read as a whole-group ping in Slack or Feishu. A name like this
 * never becomes a mention, even of a member called that (Warden #82 point 4):
 * only single-member mentions are ever written to an IM.
 */
const GROUP_PING_NAMES = new Set(["here", "channel", "everyone", "all", "所有人", "全体成员"]);

/**
 * The member's name as written after `@`: cleaned as every external name is
 * (normalizeAgentExternalSenderDisplayName: one line, NFKC, no invisible
 * characters, no `@ # : + [ ]`, at most 80 characters, `unknown` when
 * nothing is left), then `（` / `）` / `(` / `)` / `"` removed and spaces made
 * one. So a written name never holds a mention, a ref, a link or the marker.
 */
export function imMemberWrittenName(name: string): string {
  // Brackets and quotes go first, so cleaning a written name again changes nothing, and a name of only
  // those is `unknown`.
  return normalizeAgentExternalSenderDisplayName(name.replace(INVISIBLE, "").replace(/[（）()"]/gu, ""))
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * The keys an IM name collides with a Raft handle by: the confusable keys
 * Raft's own handles are kept apart with (handleConfusableKeys), taken after
 * invisible characters are removed. Compare them with the stored
 * `handle_key_a` / `handle_key_b` of the server's people and agents.
 */
export function imNameCollisionKeys(name: string): HandleConfusableKeys {
  return handleConfusableKeys(name.replace(INVISIBLE, ""));
}

/**
 * Whether `name` needs the source marker: it collides with a Raft account, a
 * Raft mention would not read all of it, or it starts or ends with `_` (which
 * Markdown could read as emphasis next to the `@`; a bare label is written
 * with no escape).
 */
export function imMemberNameNeedsMarker(name: string, collidesWithRaftAccount: boolean): boolean {
  const written = imMemberWrittenName(name);
  return collidesWithRaftAccount || !WHOLE_RAFT_NAME.test(written) || /^_|_$/u.test(written);
}

/** The text a body holds for an IM member: `@名字`, or `@名字（Slack）` / `@名字（飞书）`. */
export function formatImMemberMention(
  provider: ImMemberMentionProvider,
  name: string,
  collidesWithRaftAccount: boolean,
): string {
  const written = imMemberWrittenName(name) || "unknown";
  return imMemberNameNeedsMarker(written, collidesWithRaftAccount)
    ? `@${written}（${PROVIDER_MARKERS[provider]}）`
    : `@${written}`;
}

export interface ImMemberMentionLabel {
  /** Null for a bare `@name`: a Raft account comes first, then the channel's IM members. */
  provider: ImMemberMentionProvider | null;
  /** The text as written, `@` (and marker) included: the source at `[start, end)`. */
  label: string;
  name: string;
  start: number;
  end: number;
}

// What may not come right before the `@` (Raft's mention boundary, as a lookbehind so two mentions may touch).
const LEFT_BOUNDARY = String.raw`(?<![\p{L}\p{N}_-])`;
const NAME_EDGE = String.raw`[^@\r\n\s]`;
// `@name（Slack）`, `@Bob Smith(飞书)`: the marker, and the whole stretch back to the nearest `@` on its line,
// which must start and end with a visible character (Tenny #82 point 3). Brackets may be part of the
// stretch; a name never holds `@`, so the stretch never reaches back past one. When the stretch names
// no member it stays text as a whole: no shorter `@` inside it is read instead.
const MARKED_PATTERN = new RegExp(
  `${LEFT_BOUNDARY}@(${NAME_EDGE}(?:[^@\\r\\n]{0,78}?${NAME_EDGE})??)[（(](slack|飞书|feishu|lark)[）)]`,
  "giu",
);
const BARE_PATTERN = new RegExp(`${LEFT_BOUNDARY}@(${RAFT_REF_USER_NAME_PATTERN})`, "gu");

/**
 * Every `@` mention written in the prose of `source`, in order: marked ones
 * (`@名字（Slack）`) and bare ones (`@名字`). Code (fenced or inline), links and
 * block quotes are skipped, so quoting a bridged message with `>` pings no
 * one. A bare `@name` inside a marked one is not read again.
 */
export function imMemberMentionLabels(source: string): ImMemberMentionLabel[] {
  const labels: ImMemberMentionLabel[] = [];
  const { code, links, quotes } = markdownStructure(source);
  visitOutsideRanges(source, [...code, ...links, ...quotes], (chunk, offset) => {
    const marked: Array<{ start: number; end: number }> = [];
    for (const match of chunk.matchAll(MARKED_PATTERN)) {
      const start = offset + match.index;
      const end = start + match[0].length;
      labels.push({ provider: MARKER_PROVIDERS.get(match[2]!.toLowerCase())!, label: match[0], name: match[1]!, start, end });
      marked.push({ start, end });
    }
    for (const match of chunk.matchAll(BARE_PATTERN)) {
      const start = offset + match.index;
      const end = start + match[0].length;
      if (marked.some((range) => start < range.end && end > range.start)) continue;
      labels.push({ provider: null, label: match[0], name: match[1]!, start, end });
    }
  });
  return labels.sort((left, right) => left.start - right.start);
}

export interface ImMemberMentionMask {
  /** `source` with the masked places blanked to spaces (same length, so offsets hold): what Raft's `@handle` reading sees. */
  masked: string;
  /** Marked labels not blanked as a whole: Raft reads them by its own rules, and they are not IM mentions of anyone. */
  prose: ImMemberMentionLabel[];
}

/**
 * What Raft's own `@handle` reading may see of `source` (Warden / Tenny #82
 * reviews): a marked label with a one-word name (`@bob（Slack）`,
 * `@bob.smith（Slack）`), or one that names a current IM member of the
 * channel's bridged provider (`isMember`: `@Bob Smith（Slack）`), is blanked as
 * a whole, so it never also mentions a Raft account. A marked stretch with a
 * space that names no member is prose, Raft's to read
 * (`@alice 帮我问一下 Bob（Slack）` still mentions alice), except a first word
 * Raft would cut short. `alsoMask` blanks more labels whole (an edit: the
 * labels its message already holds as IM mentions).
 */
export function maskImMemberMentions(
  source: string,
  isMember: (label: ImMemberMentionLabel) => boolean = () => false,
  alsoMask: (label: ImMemberMentionLabel) => boolean = () => false,
): ImMemberMentionMask {
  const ranges: Array<{ start: number; end: number }> = [];
  const prose: ImMemberMentionLabel[] = [];
  for (const label of imMemberMentionLabels(source)) {
    // A one-word marked name is the writer saying "this is the IM's person": never a Raft account, even when
    // it names no current member (Warden #82 review). A stretch with a space may be prose.
    if ((label.provider !== null && (isMember(label) || !/\s/u.test(label.name))) || alsoMask(label)) {
      ranges.push({ start: label.start, end: label.end });
      continue;
    }
    if (label.provider === null) continue;
    prose.push(label);
    const firstWord = label.name.split(/\s/u)[0]!;
    if (!WHOLE_RAFT_NAME.test(firstWord)) ranges.push({ start: label.start, end: label.start + 1 + firstWord.length });
  }
  if (ranges.length === 0) return { masked: source, prose };
  let masked = "";
  let cursor = 0;
  for (const range of ranges) {
    masked += source.slice(cursor, range.start) + " ".repeat(range.end - range.start);
    cursor = range.end;
  }
  return { masked: masked + source.slice(cursor), prose };
}

/**
 * The key two IM names are compared by: the written name
 * (imMemberWrittenName), lower case. Null for a name that can never be a
 * mention: empty, the `unknown` placeholder, or a group-ping name.
 */
export function imMemberNameKey(name: string): string | null {
  const key = imMemberWrittenName(name).toLocaleLowerCase("en-US");
  if (!key || key === "unknown" || GROUP_PING_NAMES.has(key)) return null;
  return key;
}

/**
 * The key of a name read from a body (a label's `name`): its Markdown escapes
 * undone first, since a marked label is stored escaped (`@Bob\\*（Slack）`),
 * then imMemberNameKey. A member's own name is keyed as it is.
 */
export function imMemberLabelNameKey(name: string): string | null {
  return imMemberNameKey(name.replace(MARKDOWN_ESCAPE, "$1"));
}

export interface ImMemberNameCandidate {
  projectionId: string;
  /** Names unique in the IM workspace (a Slack username). Empty for Feishu. */
  uniqueNames: readonly string[];
  /** Names the member can change and share with others (display names). */
  displayNames: readonly string[];
}

export type ImMemberNameMatch =
  | { kind: "unique"; projectionId: string }
  | { kind: "none" }
  | { kind: "ambiguous"; projectionIds: string[] }
  | { kind: "invalid" };

/**
 * Which one current member `name` names (Warden #82 point 3): a member whose
 * workspace-unique name (Slack username) matches wins outright; otherwise a
 * display name counts only when exactly one member has it. Two members
 * matching the same way is ambiguous, and ambiguous is never a mention.
 */
export function matchImMemberName(name: string, candidates: readonly ImMemberNameCandidate[]): ImMemberNameMatch {
  const key = imMemberLabelNameKey(name);
  if (!key) return { kind: "invalid" };
  const matching = (names: (candidate: ImMemberNameCandidate) => readonly string[]) => [
    ...new Set(candidates
      .filter((candidate) => names(candidate).some((candidateName) => imMemberNameKey(candidateName) === key))
      .map((candidate) => candidate.projectionId)),
  ];
  for (const ids of [matching((candidate) => candidate.uniqueNames), matching((candidate) => candidate.displayNames)]) {
    if (ids.length === 1) return { kind: "unique", projectionId: ids[0]! };
    if (ids.length > 1) return { kind: "ambiguous", projectionIds: ids.sort() };
  }
  return { kind: "none" };
}

/**
 * An old-form label for a Slack or Feishu member, as bodies wrote them before
 * #82 (and still write a name nothing is left of): `+slack:bob`,
 * `+slack:"Bob Smith"`, `+feishu:"张三"`. It calls no one; a send that holds
 * one is told so, with the `@名字（Slack）` form to write instead
 * (#botiverse-raft-IM-bridge:#86, Sage).
 */
export interface ImMemberOldLabel {
  provider: ImMemberMentionProvider;
  /** The text as written: the source at `[start, end)`. */
  label: string;
  /** The name as written (Markdown escapes kept, as a body stores it). */
  name: string;
  start: number;
  end: number;
}

// `+slack:` / `+feishu:` and a quoted name on one line, or one word of name characters (a body escapes `_` as `\_`).
const OLD_LABEL_PATTERN = /(?<![\p{L}\p{N}_-])\+(slack|feishu):(?:"([^"\r\n]{1,200})"|((?:[\p{L}\p{N}._-]|\\_){1,200}))/giu;

/** Whether `source` may hold an old-form label (a cheap test before imMemberOldLabels). */
export function mayHoldImMemberOldLabel(source: string): boolean {
  return /\+(?:slack|feishu):/iu.test(source);
}

/**
 * Every old-form label in the prose of `source`, in order. Code, links and
 * block quotes are skipped, as imMemberMentionLabels skips them: quoting a
 * bridged message is not writing its labels. A one-word name ends before
 * trailing dots (`+slack:bob.` at a sentence's end names `bob`).
 */
export function imMemberOldLabels(source: string): ImMemberOldLabel[] {
  const labels: ImMemberOldLabel[] = [];
  if (!mayHoldImMemberOldLabel(source)) return labels;
  const { code, links, quotes } = markdownStructure(source);
  visitOutsideRanges(source, [...code, ...links, ...quotes], (chunk, offset) => {
    for (const match of chunk.matchAll(OLD_LABEL_PATTERN)) {
      const quoted = match[2] !== undefined;
      const name = quoted ? match[2]! : match[3]!.replace(/\.+$/u, "");
      if (!name) continue;
      const length = quoted ? match[0].length : match[0].length - (match[3]!.length - name.length);
      const start = offset + match.index;
      labels.push({ provider: match[1]!.toLowerCase() as ImMemberMentionProvider, label: match[0].slice(0, length), name, start, end: start + length });
    }
  });
  return labels.sort((left, right) => left.start - right.start);
}

/**
 * The `@名字（Slack）` / `@名字（飞书）` a sender writes in place of an old-form
 * label whose name fits one current member: the name read back from the body
 * (escapes undone), always with its source, which names that member whatever
 * Raft accounts are called.
 */
export function imMemberOldLabelReplacement(label: Pick<ImMemberOldLabel, "provider" | "name">): string {
  return `@${imMemberWrittenName(label.name.replace(MARKDOWN_ESCAPE, "$1"))}（${PROVIDER_MARKERS[label.provider]}）`;
}
