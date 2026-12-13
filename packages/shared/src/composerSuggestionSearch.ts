import { composerGeneratedPinyin } from "./generated/composerPinyinData";

export const COMPOSER_SUGGESTION_MAX_RESULTS = 30;
const MAX_PREPARED_FIELD_CACHE_SIZE = 4096;

export interface ComposerSuggestionSearchField {
  raw: string;
  priority: number;
}

export interface ComposerSuggestionSearchEntry<T> {
  index: number;
  suggestion: T;
  fields: ComposerSuggestionSearchField[];
  /**
   * Ranked within a match band, lowest first (absent is 0; see `matchBand`): among the strong
   * matches a lower tier comes first, but an exact name always leads and a loose fuzzy match
   * always trails. (Global search no longer sets it: the server ranks channels and people by
   * their status, docs/contracts/web-search.md.)
   */
  tier?: number;
}

/**
 * How a field matched, lower is stronger. `rank`: 0 exact, 1 prefix, 2 word start, 3 substring
 * (all on the separator-stripped text, or its pinyin for an exact match), 4 pinyin, 5 pinyin
 * initials, 6 subsequence, 7 raw substring (symbols).
 */
export interface ComposerSuggestionScore {
  rank: number;
  fieldPriority: number;
  position: number;
  gap: number;
}

/** A query prepared once for scoring many entries (`prepareComposerSuggestionQuery`). */
export interface ComposerSuggestionQueryKey {
  rawLowercase: string;
  compact: string;
  tokens: string[];
  pinyinFull: string;
  pinyinInitials: string;
  variants: string[];
  isBlank: boolean;
  enablesFuzzy: boolean;
}

interface ComposerNormalizedSearchText {
  tokens: string[];
  compact: string;
}

export function rankComposerSuggestions<T>(query: string, entries: ComposerSuggestionSearchEntry<T>[]): T[] {
  const queryKey = buildComposerSuggestionQueryKey(query);
  if (queryKey.isBlank) return entries.map((entry) => entry.suggestion);

  return entries
    .map((entry) => {
      const score = scoreComposerSuggestionFields(queryKey, entry.fields);
      return score ? { index: entry.index, tier: entry.tier ?? 0, suggestion: entry.suggestion, score } : null;
    })
    .filter((entry): entry is { index: number; tier: number; suggestion: T; score: ComposerSuggestionScore } => entry != null)
    .sort((a, b) => compareRankedSuggestion(a, b))
    .slice(0, COMPOSER_SUGGESTION_MAX_RESULTS)
    .map((entry) => entry.suggestion);
}

export function rankBasicComposerSuggestions<T>(query: string, entries: ComposerSuggestionSearchEntry<T>[]): T[] {
  const normalizedQuery = query.trim().replace(/^[@#]/, "").toLowerCase();
  if (!normalizedQuery) return entries.map((entry) => entry.suggestion);

  return entries
    .map((entry) => {
      const matches = entry.fields
        .map((field) => {
          const raw = field.raw.toLowerCase();
          const position = raw.indexOf(normalizedQuery);
          if (position < 0) return null;
          const rank = raw === normalizedQuery ? 0 : position === 0 ? 1 : 2;
          return { rank, fieldPriority: field.priority, position };
        })
        .filter((match): match is { rank: number; fieldPriority: number; position: number } => match != null)
        .sort((a, b) => a.rank - b.rank || a.fieldPriority - b.fieldPriority || a.position - b.position);
      const score = matches[0];
      return score ? { index: entry.index, tier: entry.tier ?? 0, suggestion: entry.suggestion, score } : null;
    })
    .filter((entry): entry is { index: number; tier: number; suggestion: T; score: { rank: number; fieldPriority: number; position: number } } => entry != null)
    .sort((a, b) => matchBand(a.score.rank) - matchBand(b.score.rank)
      || a.tier - b.tier
      || a.score.rank - b.score.rank
      || a.score.fieldPriority - b.score.fieldPriority
      || a.score.position - b.score.position
      || a.index - b.index)
    .slice(0, COMPOSER_SUGGESTION_MAX_RESULTS)
    .map((entry) => entry.suggestion);
}

export function normalizeComposerSearchText(raw: string): ComposerNormalizedSearchText {
  const tokens: string[] = [];
  let current = "";
  const flush = () => {
    if (current) {
      tokens.push(current);
      current = "";
    }
  };

  for (const char of raw) {
    const normalized = char.toLowerCase();
    if (isComposerSearchTokenChar(normalized)) {
      current += normalized;
    } else {
      flush();
    }
  }
  flush();

  return { tokens, compact: tokens.join("") };
}

export function toComposerPinyinFull(raw: string): string {
  let result = "";
  for (const char of raw) {
    const pinyin = composerGeneratedPinyin(char);
    if (pinyin) {
      result += pinyin;
      continue;
    }
    const latin = composerLatinSearchChar(char);
    if (latin) result += latin;
  }
  return result;
}

export function toComposerPinyinInitials(raw: string): string {
  let result = "";
  let previousWasToken = false;
  for (const char of raw) {
    const pinyin = composerGeneratedPinyin(char);
    if (pinyin) {
      result += pinyin[0];
      previousWasToken = false;
      continue;
    }
    if (isAsciiLetterOrDigit(char)) {
      if (!previousWasToken) result += char.toLowerCase();
      previousWasToken = true;
    } else {
      previousWasToken = false;
    }
  }
  return result;
}

/** The query as `rankComposerSuggestions` reads it (trimmed, a leading `@`/`#` dropped). */
export function prepareComposerSuggestionQuery(query: string): ComposerSuggestionQueryKey {
  return buildComposerSuggestionQueryKey(query);
}

/** The best match of `query` over `fields` (as `rankComposerSuggestions` scores an entry); null: no match or a blank query. */
export function scoreComposerSuggestionFields(
  query: ComposerSuggestionQueryKey,
  fields: readonly ComposerSuggestionSearchField[],
): ComposerSuggestionScore | null {
  if (query.isBlank) return null;
  return minScore(fields.map((field) => scoreComposerSuggestionField(field, query)));
}

function buildComposerSuggestionQueryKey(query: string): ComposerSuggestionQueryKey {
  const clean = query.trim().replace(/^[@#]/, "");
  const normalized = normalizeComposerSearchText(clean);
  const pinyinFull = toComposerPinyinFull(clean);
  const variants = [...new Set([normalized.compact, pinyinFull].map((variant) => variant.trim()).filter(Boolean))];
  return {
    rawLowercase: clean.toLowerCase(),
    compact: normalized.compact,
    tokens: normalized.tokens,
    pinyinFull,
    pinyinInitials: toComposerPinyinInitials(clean),
    variants,
    isBlank: clean.toLowerCase().trim().length === 0,
    enablesFuzzy: normalized.compact.length >= 2,
  };
}

interface PreparedComposerSearchField {
  rawLowercase: string;
  normalized: ComposerNormalizedSearchText;
  pinyinFull: string;
  pinyinInitials: string;
  isEmpty: boolean;
}

const preparedFieldCache = new Map<string, PreparedComposerSearchField>();

function prepareComposerSearchField(raw: string): PreparedComposerSearchField {
  const cached = preparedFieldCache.get(raw);
  if (cached) return cached;

  const rawLowercase = raw.toLowerCase();
  const normalized = normalizeComposerSearchText(raw);
  const pinyinFull = toComposerPinyinFull(raw);
  const pinyinInitials = toComposerPinyinInitials(raw);
  const prepared: PreparedComposerSearchField = {
    rawLowercase,
    normalized,
    pinyinFull,
    pinyinInitials,
    isEmpty: !normalized.compact && !pinyinFull && !pinyinInitials,
  };

  if (preparedFieldCache.size >= MAX_PREPARED_FIELD_CACHE_SIZE) {
    const oldestKey = preparedFieldCache.keys().next().value;
    if (oldestKey !== undefined) preparedFieldCache.delete(oldestKey);
  }
  preparedFieldCache.set(raw, prepared);
  return prepared;
}

function scoreComposerSuggestionField(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
): ComposerSuggestionScore | null {
  if (!field.raw) return null;
  const { rawLowercase, normalized, pinyinFull, pinyinInitials, isEmpty } = prepareComposerSearchField(field.raw);

  if (isEmpty) return null;

  return exactScore(field, query, normalized, pinyinFull)
    ?? prefixScore(field, query, normalized)
    ?? tokenPrefixScore(field, query, normalized)
    ?? substringScore(field, query, normalized)
    ?? pinyinFullScore(field, query, pinyinFull)
    ?? pinyinInitialsScore(field, query, pinyinInitials)
    ?? fuzzySubsequenceScore(field, query, normalized, pinyinFull)
    ?? legacySubstringScore(field, query, rawLowercase);
}

function exactScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  normalized: ComposerNormalizedSearchText,
  pinyinFull: string,
): ComposerSuggestionScore | null {
  return query.variants.some((variant) => normalized.compact === variant || pinyinFull === variant)
    ? { rank: 0, fieldPriority: field.priority, position: 0, gap: 0 }
    : null;
}

function prefixScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  normalized: ComposerNormalizedSearchText,
): ComposerSuggestionScore | null {
  const variant = query.variants.find((candidate) => normalized.compact.startsWith(candidate));
  return variant
    ? { rank: 1, fieldPriority: field.priority, position: 0, gap: normalized.compact.length - variant.length }
    : null;
}

function tokenPrefixScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  normalized: ComposerNormalizedSearchText,
): ComposerSuggestionScore | null {
  if (query.tokens.length === 0 || normalized.tokens.length === 0) return null;
  const matchIndex = normalized.tokens.findIndex((token) => token.startsWith(query.tokens[0] ?? ""));
  if (matchIndex < 0) return null;

  let candidateIndex = matchIndex;
  for (const queryToken of query.tokens) {
    while (candidateIndex < normalized.tokens.length && !normalized.tokens[candidateIndex]?.startsWith(queryToken)) {
      candidateIndex += 1;
    }
    if (candidateIndex >= normalized.tokens.length) return null;
    candidateIndex += 1;
  }

  return {
    rank: 2,
    fieldPriority: field.priority,
    position: matchIndex,
    gap: candidateIndex - matchIndex - query.tokens.length,
  };
}

function substringScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  normalized: ComposerNormalizedSearchText,
): ComposerSuggestionScore | null {
  const bestPosition = minNumber(query.variants.map((variant) => normalized.compact.indexOf(variant)).filter((index) => index >= 0));
  return bestPosition == null
    ? null
    : { rank: 3, fieldPriority: field.priority, position: bestPosition, gap: 0 };
}

function pinyinFullScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  pinyinFull: string,
): ComposerSuggestionScore | null {
  if (field.priority > 1 || !query.enablesFuzzy) return null;
  const bestPosition = minNumber(query.variants.map((variant) => pinyinFull.indexOf(variant)).filter((index) => index >= 0));
  return bestPosition == null
    ? null
    : { rank: 4, fieldPriority: field.priority, position: bestPosition, gap: 0 };
}

function pinyinInitialsScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  pinyinInitials: string,
): ComposerSuggestionScore | null {
  if (field.priority > 1 || !query.enablesFuzzy || query.compact.length < 2) return null;
  const position = pinyinInitials.indexOf(query.compact);
  return position < 0 ? null : { rank: 5, fieldPriority: field.priority, position, gap: 0 };
}

function fuzzySubsequenceScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  normalized: ComposerNormalizedSearchText,
  pinyinFull: string,
): ComposerSuggestionScore | null {
  if (field.priority > 1 || !query.enablesFuzzy || query.compact.length < 3) return null;
  const compactScore = boundedSubsequenceScore(normalized.compact, query.compact);
  const pinyinScore = boundedSubsequenceScore(pinyinFull, query.compact);
  const score = minScore([compactScore, pinyinScore]);
  return score ? { ...score, rank: 6, fieldPriority: field.priority } : null;
}

function legacySubstringScore(
  field: ComposerSuggestionSearchField,
  query: ComposerSuggestionQueryKey,
  rawLowercase: string,
): ComposerSuggestionScore | null {
  if (!query.rawLowercase) return null;
  const position = rawLowercase.indexOf(query.rawLowercase);
  return position < 0 ? null : { rank: 7, fieldPriority: field.priority, position, gap: 0 };
}

function boundedSubsequenceScore(candidate: string, query: string): ComposerSuggestionScore | null {
  if (!candidate || !query) return null;
  let searchFrom = 0;
  let first = -1;
  let last = -1;
  for (const char of query) {
    const index = candidate.indexOf(char, searchFrom);
    if (index < 0) return null;
    if (first < 0) first = index;
    last = index;
    searchFrom = index + 1;
  }
  const span = last - first + 1;
  const gap = span - query.length;
  const allowedGap = Math.max(2, query.length * 2);
  return gap > allowedGap ? null : { rank: 6, fieldPriority: 0, position: first, gap };
}

/**
 * How much a tier may outrank match quality: an exact name always comes first, then the strong
 * matches (prefix, word starts, substrings: ranks 1-5) by tier, then the loose fuzzy ones (6-7).
 * So an archived channel or one you haven't joined still wins on its exact name (Enter goes to it,
 * and the cap never drops it), and never loses to a loose match elsewhere.
 */
function matchBand(rank: number): number {
  return rank === 0 ? 0 : rank <= 5 ? 1 : 2;
}

function compareRankedSuggestion<T>(
  a: { index: number; tier: number; score: ComposerSuggestionScore; suggestion: T },
  b: { index: number; tier: number; score: ComposerSuggestionScore; suggestion: T },
): number {
  return matchBand(a.score.rank) - matchBand(b.score.rank)
    || a.tier - b.tier
    || a.score.rank - b.score.rank
    || a.score.fieldPriority - b.score.fieldPriority
    || a.score.position - b.score.position
    || a.score.gap - b.score.gap
    || a.index - b.index;
}

function minScore(scores: Array<ComposerSuggestionScore | null>): ComposerSuggestionScore | null {
  return scores
    .filter((score): score is ComposerSuggestionScore => score != null)
    .sort((a, b) => a.rank - b.rank || a.fieldPriority - b.fieldPriority || a.position - b.position || a.gap - b.gap)[0] ?? null;
}

function minNumber(values: number[]): number | null {
  return values.length > 0 ? Math.min(...values) : null;
}

function composerLatinSearchChar(char: string): string | null {
  const normalized = char.toLowerCase();
  return isAsciiLetterOrDigit(normalized) ? normalized : null;
}

function isComposerSearchTokenChar(char: string): boolean {
  return isLetterOrDigit(char) || isBasicCjk(char);
}

function isLetterOrDigit(char: string): boolean {
  return isAsciiLetterOrDigit(char) || /^\p{L}$|^\p{N}$/u.test(char);
}

function isAsciiLetterOrDigit(char: string): boolean {
  return /^[a-z0-9]$/i.test(char);
}

function isBasicCjk(char: string): boolean {
  const code = char.codePointAt(0);
  return code != null && code >= 0x4e00 && code <= 0x9fff;
}
