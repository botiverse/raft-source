// Which channels and people a search finds, and in which order: the one rule
// behind `GET /api/search`'s core groups (docs/contracts/web-search.md,
// Ranking). It finds every row the clients' local ranker
// (`rankComposerSuggestions`, with the same fields) finds (the same rows, but
// for a name of symbols only, also matched literally here), so the server's
// answer never drops a row the client had already drawn from local data.
// Vectors: searchEntityRanking.v1.vector.json (also for the app's Kotlin port).
import {
  prepareComposerSuggestionQuery,
  scoreComposerSuggestionFields,
  type ComposerSuggestionQueryKey,
  type ComposerSuggestionScore,
  type ComposerSuggestionSearchField,
} from "./composerSuggestionSearch";

/** A name read literally (lowercased): 0 exact, 1 prefix, 2 word start, 3 substring. */
export type SearchLiteralStrength = 0 | 1 | 2 | 3;

const WORD_SEPARATOR = /[\s\-_./]/;

/** How `text` contains `words` (already lowercased) as typed; null: it doesn't. */
export function searchLiteralStrength(text: string | null | undefined, words: string): SearchLiteralStrength | null {
  if (!text || !words) return null;
  const value = text.toLowerCase();
  if (value === words) return 0;
  if (value.startsWith(words)) return 1;
  for (let at = value.indexOf(words, 1); at !== -1; at = value.indexOf(words, at + 1)) {
    if (WORD_SEPARATOR.test(value[at - 1]!)) return 2;
  }
  return value.includes(words) ? 3 : null;
}

/**
 * The bands, in order. An exact name leads whatever its tier (Enter goes to
 * it); a row found only by its description comes after every literal name
 * match; a row found only by the fuzzy forms of its name (pinyin, pinyin
 * initials, letters in order, the name without separators) comes last.
 */
export const SEARCH_ENTITY_BAND = { exactName: 0, name: 1, description: 2, fuzzyName: 3 } as const;
export type SearchEntityBand = (typeof SEARCH_ENTITY_BAND)[keyof typeof SEARCH_ENTITY_BAND];

export interface SearchEntityQuery {
  /** Trimmed, lowercased, inner whitespace collapsed, the group's leading sigil dropped. */
  words: string;
  matcher: ComposerSuggestionQueryKey;
}

/** The words as a group matches them; `words` is empty when nothing is left to match. */
export function prepareSearchEntityQuery(raw: string, sigil: "#" | "@"): SearchEntityQuery {
  const collapsed = raw.trim().toLowerCase().replace(/\s+/g, " ");
  const words = (collapsed.startsWith(sigil) ? collapsed.slice(1) : collapsed).trim();
  return { words, matcher: prepareComposerSuggestionQuery(words) };
}

export interface SearchEntityFields {
  /**
   * The names, the one shown first: a channel's name; a person's shown name
   * (display name, else handle), then the handle. Fuzzy forms apply to these.
   */
  names: ReadonlyArray<string | null | undefined>;
  description?: string | null;
  /** Other words that find the row, matched as text like the description (the reader's own row: SEARCH_ENTITY_SELF_ALIASES). */
  aliases?: ReadonlyArray<string>;
}

/** The words that find the reader's own person row (their self-DM). */
export const SEARCH_ENTITY_SELF_ALIASES: readonly string[] = ["self", "me", "myself", "self dm"];

export interface SearchEntityMatch {
  band: SearchEntityBand;
  /** Within the band: the literal strength (name bands) or the fuzzy rank; 0 for a description. */
  strength: number;
  /** The fuzzy match's field, position and gap (fuzzy band only). */
  fuzzy: ComposerSuggestionScore | null;
}

/** The fields the local ranker gets for a row (web searchEntities.ts uses this): names at 0, 1, …; the description at 3; aliases at 4. */
export function searchEntityMatcherFields(fields: SearchEntityFields): ComposerSuggestionSearchField[] {
  const out: ComposerSuggestionSearchField[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined, priority: number) => {
    const value = raw?.trim();
    const key = value?.toLowerCase().replace(/\s+/g, " ");
    if (!value || !key || seen.has(key)) return;
    seen.add(key);
    out.push({ raw: value, priority });
  };
  fields.names.forEach((name, index) => push(name, Math.min(index, 2)));
  push(fields.description, 3);
  for (const alias of fields.aliases ?? []) push(alias, 4);
  return out;
}

/** How a row matches the query; null: not found. A description or alias match is the description band. */
export function matchSearchEntity(query: SearchEntityQuery, fields: SearchEntityFields): SearchEntityMatch | null {
  if (!query.words) return null;
  let literal: SearchLiteralStrength | null = null;
  for (const name of fields.names) {
    const strength = searchLiteralStrength(name, query.words);
    if (strength !== null && (literal === null || strength < literal)) literal = strength;
  }
  if (literal === 0) return { band: SEARCH_ENTITY_BAND.exactName, strength: 0, fuzzy: null };
  if (literal !== null) return { band: SEARCH_ENTITY_BAND.name, strength: literal, fuzzy: null };

  const matcherFields = searchEntityMatcherFields(fields);
  const nameFields = matcherFields.filter((field) => field.priority < 3);
  const otherFields = matcherFields.filter((field) => field.priority >= 3);
  if (
    searchLiteralStrength(fields.description, query.words) !== null
    || scoreComposerSuggestionFields(query.matcher, otherFields) !== null
  ) {
    return { band: SEARCH_ENTITY_BAND.description, strength: 0, fuzzy: null };
  }
  const fuzzy = scoreComposerSuggestionFields(query.matcher, nameFields);
  return fuzzy ? { band: SEARCH_ENTITY_BAND.fuzzyName, strength: fuzzy.rank, fuzzy } : null;
}

export interface RankedSearchEntity {
  match: SearchEntityMatch;
  /** Channels: live and joined 0, live not joined 1, archived 2. People: 0. */
  tier: number;
  /** The sort name, lowercased (a person's shown name). */
  name: string;
  id: string;
}

/** Band, then tier, then strength (and a fuzzy match's field, position, gap), then name, then id. */
export function compareSearchEntities(a: RankedSearchEntity, b: RankedSearchEntity): number {
  return a.match.band - b.match.band
    || a.tier - b.tier
    || a.match.strength - b.match.strength
    || (a.match.fuzzy && b.match.fuzzy
      ? a.match.fuzzy.fieldPriority - b.match.fuzzy.fieldPriority
        || a.match.fuzzy.position - b.match.fuzzy.position
        || a.match.fuzzy.gap - b.match.fuzzy.gap
      : 0)
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
