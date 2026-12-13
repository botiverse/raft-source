/**
 * What an MCP server says about itself in its `initialize` answer (`serverInfo` and
 * `instructions`), reduced to what the "add an App by its address" form may pre-fill (list-02).
 *
 * Everything here is untrusted third-party text: plain text only (control and bidi-override
 * characters removed, one-line fields on one line), length-capped, URLs https only, an icon only as
 * an https URL or a small `data:` image (raster or SVG: Raft only ever fetches it server-side and
 * stores its re-encoded bitmap, an SVG rasterised; never shows it as is). Nothing is saved to the
 * App's profile from it; the form pre-fills editable fields and the manager saves.
 */

import { APP_NAME_MAX_LENGTH } from "@botiverse/raft-shared";
import { sanitizeOneLineName } from "./oneLineName";

/** A server's suggestion for the App's profile. Absent fields: the server did not say (or said something unusable). */
export interface McpServerSuggestion {
  /** `serverInfo.name` (falls back to `title`). One line. */
  name: string;
  /** `serverInfo.title` (MCP 2025-06-18+). One line. */
  title?: string;
  /** `serverInfo.description` (MCP 2025-11-25+). Plain text. */
  description?: string;
  /** The `initialize` result's `instructions`: how to use the server, written for a model. Plain text. */
  instructions?: string;
  /** `serverInfo.websiteUrl`, https only. */
  websiteUrl?: string;
  /** One of `serverInfo.icons`: an https URL, or a raster `data:` image within MCP_SUGGESTED_ICON_DATA_MAX_CHARS. */
  iconUrl?: string;
}

/** What Raft stores and shows of a server's `initialize` answer (`managed_mcp_servers.server_info`). */
export interface McpStoredServerInfo {
  protocolVersion: string;
  name?: string;
  version?: string;
  /** Manager-only in the App view (`server.suggested`). */
  suggested?: McpServerSuggestion;
}

/**
 * How much of `serverInfo.name` / `title` is read before it is made into a name. What is suggested
 * as the App's name is then cut to APP_NAME_MAX_LENGTH characters (`suggestedName`), the limit of
 * every App's name, so the form shows a name that saves as it is.
 */
export const MCP_SUGGESTED_NAME_MAX_CHARS = 120;
export const MCP_SUGGESTED_TEXT_MAX_CHARS = 4_000;
export const MCP_SUGGESTED_URL_MAX_CHARS = 2_000;
export const MCP_SUGGESTED_ICON_DATA_MAX_CHARS = 64 * 1024;
const VERSION_MAX_CHARS = 64;
const PROTOCOL_VERSION_MAX_CHARS = 32;
const MAX_ICONS_CONSIDERED = 16;

/**
 * The icon formats taken. SVG too (#proj-apps:#152): it is only ever rasterised by the server's SVG
 * pipeline (lib/svgRaster.ts, which loads nothing outside the document) and stored as a bitmap.
 */
export const MCP_SUGGESTED_ICON_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/svg+xml"]);
const DATA_ICON = /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/u;

// Every format character (Unicode Cf: bidi marks, overrides and isolates, zero-width spaces, soft
// hyphens, tag characters, ...) can make text read differently from what it is, or hide text; the
// combining grapheme joiner (U+034F) too. ZWJ (U+200D) is kept: emoji sequences use it.
const INVISIBLE = /(?!\u200D)[\p{Cf}\u034F]/gu;
const LINE_BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/gu;
const CONTROL = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/gu;
// A UTF-16 surrogate without its pair: Postgres jsonb refuses one, which would fail the whole write.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * The start of `value` that can matter after the cap, as well-formed, NFC, visible text. Cut BEFORE
 * any other pattern runs: the answer may be up to 1 MiB of a hostile server's choosing, and the
 * work here is synchronous. Generous (4 code units per kept character) so whitespace and removed
 * characters still leave `maxChars` of text.
 */
function visibleText(value: string, maxChars: number): string {
  return value.slice(0, maxChars * 4).replace(LONE_SURROGATE, "\uFFFD").normalize("NFC").replace(INVISIBLE, "");
}

/**
 * At most `maxChars` UTF-16 code units, a bound on what is read and stored. Never splits a
 * surrogate pair. A name the App may take is cut again to its limit (`suggestedName`).
 */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end).trimEnd();
}

/** One line of plain text, or undefined when nothing is left. */
export function suggestedLine(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = visibleText(value, maxChars).replace(LINE_BREAKS, " ").replace(/\t/gu, " ")
    .replace(CONTROL, "").replace(/\s+/gu, " ").trim();
  return text ? truncate(text, maxChars) : undefined;
}

/**
 * A name the App may take: one line of visible text, at most APP_NAME_MAX_LENGTH characters
 * (sanitizeOneLineName, the rule for every App's name), or undefined.
 */
export function suggestedName(value: unknown): string | undefined {
  return sanitizeOneLineName(suggestedLine(value, MCP_SUGGESTED_NAME_MAX_CHARS), APP_NAME_MAX_LENGTH) ?? undefined;
}

/** Plain text that keeps its line breaks (at most one blank line in a row), or undefined. */
export function suggestedText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = visibleText(value, maxChars).replace(LINE_BREAKS, "\n").replace(/\t/gu, " ")
    .replace(CONTROL, "")
    .split("\n").map((line) => line.trimEnd()).join("\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
  return text ? truncate(text, maxChars) : undefined;
}

/** An https URL without credentials, or undefined. */
export function suggestedHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MCP_SUGGESTED_URL_MAX_CHARS) return undefined;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return undefined; }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return undefined;
  // A fragment is never sent, and the managed-MCP fetch refuses a URL with one.
  url.hash = "";
  const out = url.toString();
  return out.length <= MCP_SUGGESTED_URL_MAX_CHARS ? out : undefined;
}

function iconSrc(icon: unknown): string | undefined {
  if (typeof icon !== "object" || icon === null) return undefined;
  const { src, mimeType } = icon as { src?: unknown; mimeType?: unknown };
  if (typeof src !== "string") return undefined;
  if (src.startsWith("data:")) {
    return src.length <= MCP_SUGGESTED_ICON_DATA_MAX_CHARS && DATA_ICON.test(src) ? src : undefined;
  }
  if (mimeType !== undefined && (typeof mimeType !== "string" || !MCP_SUGGESTED_ICON_MIME_TYPES.has(mimeType.toLowerCase()))) return undefined;
  const url = suggestedHttpsUrl(src);
  // A compressed SVG is refused (the logo store refuses gzip).
  if (!url || /\.svgz$/iu.test(new URL(url).pathname)) return undefined;
  return url;
}

/**
 * The first usable icon, preferring one not made for a dark background (Raft shows logos on light
 * and dark), and among those a raster one over an SVG (what was taken before SVG was).
 */
export function suggestedIconUrl(icons: unknown): string | undefined {
  if (!Array.isArray(icons)) return undefined;
  const considered = icons.slice(0, MAX_ICONS_CONSIDERED);
  const usable = considered.filter((icon) => iconSrc(icon) !== undefined);
  const light = usable.filter((icon) => (icon as { theme?: unknown }).theme !== "dark");
  const preferred = light.find((icon) => !isSvgIcon(icon)) ?? light[0] ?? usable[0];
  return preferred === undefined ? undefined : iconSrc(preferred);
}

function isSvgIcon(icon: unknown): boolean {
  const { mimeType } = icon as { mimeType?: unknown };
  const src = iconSrc(icon)!;
  return (typeof mimeType === "string" && mimeType.toLowerCase() === "image/svg+xml")
    || src.startsWith("data:image/svg+xml")
    || (!src.startsWith("data:") && /\.svg$/iu.test(new URL(src).pathname));
}

/** The suggestion from an `initialize` answer; undefined when it names nothing usable. */
export function mcpServerSuggestion(serverInfo: unknown, instructions: unknown): McpServerSuggestion | undefined {
  const info = typeof serverInfo === "object" && serverInfo !== null ? serverInfo as Record<string, unknown> : {};
  const title = suggestedName(info.title);
  const name = suggestedName(info.name) ?? title;
  if (!name) return undefined;
  const description = suggestedText(info.description, MCP_SUGGESTED_TEXT_MAX_CHARS);
  const usage = suggestedText(instructions, MCP_SUGGESTED_TEXT_MAX_CHARS);
  const websiteUrl = suggestedHttpsUrl(info.websiteUrl);
  const iconUrl = suggestedIconUrl(info.icons);
  return {
    name,
    ...(title && title !== name ? { title } : {}),
    ...(description ? { description } : {}),
    ...(usage ? { instructions: usage } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(iconUrl ? { iconUrl } : {}),
  };
}

/** The stored server info for an `initialize` answer: protocol version, name and version, and the suggestion. */
export function mcpStoredServerInfo(protocolVersion: string | undefined, serverInfo: unknown, instructions: unknown): McpStoredServerInfo {
  const info = typeof serverInfo === "object" && serverInfo !== null ? serverInfo as Record<string, unknown> : {};
  // The add form falls back to this name when the server suggests none, so it is a name the App may take.
  const name = suggestedName(info.name);
  const version = suggestedLine(info.version, VERSION_MAX_CHARS);
  const suggested = mcpServerSuggestion(serverInfo, instructions);
  return {
    protocolVersion: suggestedLine(protocolVersion, PROTOCOL_VERSION_MAX_CHARS) ?? "unknown",
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    ...(suggested ? { suggested } : {}),
  };
}

/** The server info every viewer sees: without the manager-only suggestion. */
export function publicMcpServerInfo(info: McpStoredServerInfo | null): Omit<McpStoredServerInfo, "suggested"> | null {
  if (!info) return null;
  const { suggested: _suggested, ...rest } = info;
  return rest;
}
