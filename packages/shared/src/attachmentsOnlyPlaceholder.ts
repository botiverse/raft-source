// A message sent with attachments and no words stores a placeholder as its
// content: the sender's rendering of the web composer's
// `message.composer.attachmentsOnlyBody` ("[1 attachment]", "[1 个附件]", ...),
// because the send route requires content. It is not words anyone wrote, and
// it is frozen in the sender's language, so the web timeline hides it, one-line
// previews label the attachments in the viewer's language instead, and the IM
// bridges do not send it as text (externalDeliveryOutboxService).
//
// Every display locale's rendering, for any count, so a placeholder stored by a
// sender in another language is recognised too. The web catalogs load lazily,
// one locale at a time, so the patterns live here; the web test
// attachmentsOnlyPlaceholder.test formats each catalog's message and checks it
// matches. A translation change adds a pattern and keeps the old one: stored
// rows keep the old text.

import type { DisplayLocale } from "./displayLocales";

const ATTACHMENTS_ONLY_PLACEHOLDER_PATTERNS: Readonly<Record<DisplayLocale, RegExp>> = {
  en: /^\[\d+ attachments?\]$/,
  es: /^\[\d+ archivos? adjuntos?\]$/,
  "pt-br": /^\[\d+ anexos?\]$/,
  ru: /^\[\d+ вложени[еяй]\]$/,
  ko: /^\[첨부 파일 \d+개\]$/,
  ja: /^\[添付ファイル \d+ 件\]$/,
  "zh-cn": /^\[\d+ 个附件\]$/,
  "zh-tw": /^\[\d+ 個附件\]$/,
};

const PATTERNS = Object.values(ATTACHMENTS_ONLY_PLACEHOLDER_PATTERNS);

/** Whether `content` is, in any display locale, the stored attachments-only placeholder. */
export function isAttachmentsOnlyPlaceholder(content: string | null | undefined): boolean {
  if (!content) return false;
  const trimmed = content.trim();
  // Every placeholder is short and bracketed; skip the patterns for real text.
  if (trimmed.length > 40 || !trimmed.startsWith("[")) return false;
  return PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * The words of a message beside its attachments: its content, or "" when the
 * content is only the attachments-only placeholder and attachments are there
 * to show. Without attachments the content is kept as written.
 */
export function messageTextBesideAttachments(content: string, attachmentCount: number | undefined): string {
  return attachmentCount && attachmentCount > 0 && isAttachmentsOnlyPlaceholder(content) ? "" : content;
}

/**
 * The composer's exact rendering of the placeholder for `count` files in each display locale: the web catalogs'
 * `message.composer.attachmentsOnlyBody` (ICU plural, `#` formatted for the locale), written out here because the
 * server has no catalogs. The web test attachmentsOnlyPlaceholder.test checks each against its catalog, counts 1..30.
 */
const ATTACHMENTS_ONLY_PLACEHOLDER_FORMS: Readonly<Record<DisplayLocale, (count: string, plural: Intl.LDMLPluralRule) => string>> = {
  en: (n, plural) => `[${n} ${plural === "one" ? "attachment" : "attachments"}]`,
  es: (n, plural) => `[${n} ${plural === "one" ? "archivo adjunto" : "archivos adjuntos"}]`,
  "pt-br": (n, plural) => `[${n} ${plural === "one" ? "anexo" : "anexos"}]`,
  ru: (n, plural) => `[${n} ${plural === "one" ? "вложение" : plural === "many" ? "вложений" : "вложения"}]`,
  ko: (n) => `[첨부 파일 ${n}개]`,
  ja: (n) => `[添付ファイル ${n} 件]`,
  "zh-cn": (n) => `[${n} 个附件]`,
  "zh-tw": (n) => `[${n} 個附件]`,
};

/** Every display locale's rendering of the attachments-only placeholder for exactly `count` files. */
export function attachmentsOnlyPlaceholdersFor(count: number): string[] {
  return (Object.entries(ATTACHMENTS_ONLY_PLACEHOLDER_FORMS) as Array<[DisplayLocale, (n: string, p: Intl.LDMLPluralRule) => string]>)
    .map(([locale, form]) => form(new Intl.NumberFormat(locale).format(count), new Intl.PluralRules(locale).select(count)));
}

/**
 * What an IM bridge sends as a person's words beside their files (externalDeliveryOutboxService; an Agent's text is
 * always sent as written, the composer never wrote it): "" only when the
 * content is, exactly (surrounding whitespace aside), the placeholder the composer writes for this many files in
 * some locale (`[2 attachments]` beside two files). Anything else goes as written: another count (`[2 attachments]`
 * typed beside one file), another spelling (`[01 attachment]`, `[1 attachments]`), more words (peng #18182).
 * Limit: a caption typed by hand that is exactly the composer's placeholder for its file count cannot be told from
 * the generated one (the stored row is the same), so it is not sent either.
 */
export function bridgedTextBesideFiles(content: string, fileCount: number): string {
  if (fileCount <= 0) return content;
  return attachmentsOnlyPlaceholdersFor(fileCount).includes(content.trim()) ? "" : content;
}
