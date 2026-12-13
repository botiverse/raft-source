/**
 * The `#` before a channel's name: made here and in channelDisplayName only
 * (tests/channelDisplayName.guard.test.ts). A channel on screen is named by
 * channelDisplayName (a Lounge by its agent, never its reserved slug); a
 * `#name` ref's text, the address a person or an agent types and the parser
 * reads, by channelRefText.
 */

/** `#name`, for channelDisplayName's label. The `#` is markup, not translatable copy. */
export function channelSigil(name: string): string {
  return `#${name}`;
}

/** The text of a `#name` ref (`#name`, `#name:<thread>`): an address, not what the channel is called on screen. */
export function channelRefText(name: string, threadShortId?: string | null): string {
  return threadShortId ? `${channelSigil(name)}:${threadShortId}` : channelSigil(name);
}
