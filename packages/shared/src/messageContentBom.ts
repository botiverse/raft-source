/**
 * A leading U+FEFF (byte order mark / zero-width no-break space) on a message
 * body: Windows tools add one to piped text (PowerShell), and it carries no
 * content. Left in place it is stored, counted, and read by clients as the
 * first character (iOS/Android laid such messages out right-to-left).
 *
 * Removes only the leading run of U+FEFF; one later in the text is kept, and
 * nothing else changes. Message sends (Server routes, the send pipeline, the
 * message body writer) and the CLI's stdin read share this helper.
 */
export function stripLeadingBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.replace(/^\uFEFF+/, "") : text;
}

/** stripLeadingBom for a value that may not be a string (a raw request body field). */
export function stripLeadingBomIfString<T>(value: T): T {
  return (typeof value === "string" ? stripLeadingBom(value) : value) as T;
}
