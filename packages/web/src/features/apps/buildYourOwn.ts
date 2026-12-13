import { NAME_MAX_LENGTH } from "@botiverse/raft-shared";
import type { MessageId } from "../../i18n/messages";
import { isAgentInMemberLists } from "../../store/agentStore";
import type { Agent } from "../../store/agentStore";

/**
 * Build your own (v7 prototype part 5 E1, #wg-apps-ux:#54): what the person can tick under "What it can do". The
 * agent may change them while it builds; the person approves the result once (the agent's `raft integration app
 * prepare` card). `request` is how the posted request names it: agents read it, so it is English in every locale.
 */
export const BUILD_CAPABILITIES = [
  { key: "signIn", labelId: "apps.build.capability.signIn", hintId: "apps.build.capability.signInHint", request: "people sign in with Raft", defaultOn: true },
  { key: "agentTools", labelId: "apps.build.capability.agentTools", hintId: "apps.build.capability.agentToolsHint", request: "agents can use it", defaultOn: true },
  { key: "cards", labelId: "apps.build.capability.cards", hintId: "apps.build.capability.cardsHint", request: "it posts cards with buttons in chat", defaultOn: false },
  { key: "linkPreviews", labelId: "apps.build.capability.linkPreviews", hintId: "apps.build.capability.linkPreviewsHint", request: "it shows previews of its links", defaultOn: true },
] as const satisfies readonly { key: string; labelId: MessageId; hintId: MessageId; request: string; defaultOn: boolean }[];

export type BuildCapability = (typeof BUILD_CAPABILITIES)[number]["key"];

export const DEFAULT_BUILD_CAPABILITIES: readonly BuildCapability[] = BUILD_CAPABILITIES.filter((c) => c.defaultOn).map((c) => c.key);

const PREFIX = "build-";
/** The most `-N` a name gets when the plain one is taken (`-2` … `-9`). */
export const BUILD_CHANNEL_MAX_ATTEMPTS = 9;
/** Room left for the slug: the channel name limit, less the prefix and a `-N`. */
const SLUG_MAX = NAME_MAX_LENGTH - PREFIX.length - 2;
/** Words that only make a name longer. */
const FILLER = new Set(["a", "an", "the", "i", "we", "you", "it", "our", "my", "your", "to", "for", "and", "or", "of", "in", "on", "with", "that", "this", "is", "are", "be", "should", "can", "will", "want", "please", "app"]);

/** Scripts written without spaces between words: one "word" here is often a whole clause. */
const UNSPACED_CHAR = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}\p{scx=Tibetan}]/u;
/** The fewest characters of such a clause worth adding after the words before it. */
const MIN_UNSPACED_TAIL = 2;

/** Whether most of the word's characters are from a script written without spaces. */
function isUnspacedWord(word: string): boolean {
  const chars = Array.from(word);
  return chars.filter((char) => UNSPACED_CHAR.test(char)).length * 2 > chars.length;
}

/** The leading characters of `word` that fit in `room` (UTF-16 units, as the name limit counts), never half a pair. */
function leadingChars(word: string, room: number): string {
  let out = "";
  for (const char of Array.from(word)) {
    if (out.length + char.length > room) break;
    out += char;
  }
  return out;
}

/**
 * The channel the build happens in: `build-` and the first words of what it should do, lowercased, letters and
 * digits only (any script: channel names take `\p{L}`), joined with `-`, so it fits the name limit with room for a
 * `-N`. A word that doesn't fit is left out, except in a script written without spaces (Chinese, Japanese, Thai …),
 * where one "word" is a whole clause: as many of its first characters as fit are kept (at least two), so
 * 「每天早上把 #general 里没回复的问题汇总给我」 is `build-每天早上把-general-里没回复的问题汇总给`. A first word longer than
 * the room is cut whatever its script. `attempt` 2 and up add `-N` when the name before it was taken. Nothing
 * usable: `build-app`.
 */
export function buildChannelName(description: string, attempt = 1): string {
  const words = description.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const meaningful = words.filter((word) => !FILLER.has(word));
  let slug = "";
  for (const word of meaningful.length > 0 ? meaningful : words) {
    const next = slug ? `${slug}-${word}` : word;
    if (next.length > SLUG_MAX) {
      if (!slug) {
        slug = leadingChars(word, SLUG_MAX);
      } else if (isUnspacedWord(word)) {
        const head = leadingChars(word, SLUG_MAX - slug.length - 1);
        if (Array.from(head).length >= MIN_UNSPACED_TAIL) slug = `${slug}-${head}`;
      }
      break;
    }
    slug = next;
  }
  const name = `${PREFIX}${slug || "app"}`;
  return attempt > 1 ? `${name}-${attempt}` : name;
}

/**
 * The request posted in the build channel (AppFather's template, #wg-apps-ux:#54 83f445c2): it @mentions the agent
 * so it wakes, says what to build and with which capabilities, and asks for the registration the person approves
 * once. English in every UI language: the agent reads it.
 */
export function buildRequestText(agentHandle: string, description: string, capabilities: readonly BuildCapability[]): string {
  const what = description.trim().replace(/\s+$/u, "");
  const chosen = BUILD_CAPABILITIES.filter((c) => capabilities.includes(c.key)).map((c) => c.request);
  const capabilityLine = chosen.length > 0 ? `Capabilities to start with: ${chosen.join("; ")}.` : "Capabilities to start with: none yet, suggest what it needs.";
  return [
    `@${agentHandle} please build a Raft App for this server: ${what}`,
    "",
    `${capabilityLine} Ask me here if anything is unclear, then prepare its registration with \`raft integration app prepare\` so I can approve it.`,
  ].join("\n");
}

/** Agents that can build: this server's, as member pickers list them; not an App's own bot or a RaftBench service. */
export function buildAgents(agents: readonly Agent[]): Agent[] {
  return agents.filter((agent) => isAgentInMemberLists(agent) && !agent.managedByAppInstallId && !agent.raftbenchService);
}
