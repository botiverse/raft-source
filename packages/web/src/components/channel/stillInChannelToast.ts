import { createIntl, createIntlCache } from "react-intl";
import { DEFAULT_LOCALE } from "../../i18n/locale";
import { shownLocaleMessages } from "../../i18n/messages";
import { TOAST_ACTION_TIMEOUT_MS, showToast } from "../toastBridge";

/**
 * A joint channel member removal that took out only this server's side of a
 * person who is still in the channel through another server
 * (#wg-rbac:#133 rule 2). The server answers `DELETE
 * /api/channels/:id/members/user/:memberId` with
 * `stillInChannel: { through: [{ id, name }], text }` and the person stays in
 * the roster. Parsed here, optional, until slock #17097 (which adds it,
 * `jointEntrySideRemovalText.ts`) is merged: a response without it means the
 * person is gone and nothing more is said.
 */
export interface StillInChannel {
  /** The other servers the person is still in the channel through; empty when the field was malformed. */
  through: Array<{ id: string; name: string }>;
  /** The server's English sentence, the fallback when `through` can't be used. */
  text: string | null;
}

export function parseStillInChannel(response: unknown): StillInChannel | null {
  if (!response || typeof response !== "object") return null;
  const field = (response as { stillInChannel?: unknown }).stillInChannel;
  if (!field || typeof field !== "object") return null;
  const { through, text } = field as { through?: unknown; text?: unknown };
  const servers = Array.isArray(through)
    && through.every((server) => server && typeof server === "object"
      && typeof (server as { id?: unknown }).id === "string"
      && typeof (server as { name?: unknown }).name === "string"
      && (server as { name: string }).name.trim() !== "")
    ? (through as Array<{ id: string; name: string }>).map(({ id, name }) => ({ id, name }))
    : [];
  return { through: servers, text: typeof text === "string" && text.trim() !== "" ? text : null };
}

const intlCache = createIntlCache();

/**
 * After a successful member removal: when the answer says the person is still
 * in the channel through other servers, an info toast says so in the shown
 * language (the servers as the locale's list), staying 8 seconds or until
 * dismissed. Without a usable `through` or the person's name, the server's
 * own sentence. Nothing when the answer has no `stillInChannel`.
 */
export function showStillInChannelToast(response: unknown, personName: string | null | undefined): void {
  const still = parseStillInChannel(response);
  if (!still) return;
  let title = still.text;
  if (still.through.length > 0 && personName) {
    const { locale, messages } = shownLocaleMessages();
    const intl = createIntl({ locale, defaultLocale: DEFAULT_LOCALE, messages }, intlCache);
    title = intl.formatMessage(
      { id: "agent.channelMembers.stillInChannelThrough" },
      { name: personName, servers: intl.formatList(still.through.map((server) => server.name), { type: "conjunction" }) },
    );
  }
  if (!title) return;
  showToast({ title, type: "info", timeout: TOAST_ACTION_TIMEOUT_MS });
}
