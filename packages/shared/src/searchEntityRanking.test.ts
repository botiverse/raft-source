import assert from "node:assert/strict";
import { rankComposerSuggestions, type ComposerSuggestionSearchEntry } from "./composerSuggestionSearch";
import {
  compareSearchEntities,
  matchSearchEntity,
  prepareSearchEntityQuery,
  SEARCH_ENTITY_BAND,
  SEARCH_ENTITY_SELF_ALIASES,
  searchEntityMatcherFields,
  type SearchEntityFields,
} from "./searchEntityRanking";
import vectors from "./searchEntityRanking.v1.vector.json" with { type: "json" };

interface Row { id: string; tier: number; sortName: string; fields: SearchEntityFields }

const rows: Record<"channels" | "people", Row[]> = {
  channels: vectors.channels.map((channel) => ({
    id: channel.id,
    tier: channel.tier,
    sortName: channel.name.toLowerCase(),
    fields: { names: [channel.name], description: channel.description },
  })),
  people: vectors.people.map((person) => ({
    id: person.id,
    tier: 0,
    sortName: (person.displayName || person.name).toLowerCase(),
    fields: {
      names: [person.displayName || person.name, person.name],
      description: person.description,
      aliases: person.self ? SEARCH_ENTITY_SELF_ALIASES : [],
    },
  })),
};

function serverOrder(group: "channels" | "people", raw: string): string[] {
  const query = prepareSearchEntityQuery(raw, group === "channels" ? "#" : "@");
  return rows[group]
    .flatMap((row) => {
      const match = matchSearchEntity(query, row.fields);
      return match ? [{ match, tier: row.tier, name: row.sortName, id: row.id }] : [];
    })
    .sort(compareSearchEntities)
    .map((entry) => entry.id);
}

function localHits(group: "channels" | "people", raw: string): string[] {
  const entries: ComposerSuggestionSearchEntry<string>[] = rows[group].map((row, index) => ({
    index,
    suggestion: row.id,
    fields: searchEntityMatcherFields(row.fields),
  }));
  return rankComposerSuggestions(raw, entries);
}

for (const vector of vectors.cases) {
  const group = vector.group as "channels" | "people";
  test(`vector ${group} ${JSON.stringify(vector.query)}: ${vector.why ?? "finds"} ${JSON.stringify(vector.expect)}`, () => {
    assert.deepEqual(serverOrder(group, vector.query), vector.expect);
    // The local ranker finds the same rows (its order may differ: it has no description band).
    assert.deepEqual([...localHits(group, vector.query)].sort(), [...vector.expect].sort());
  });
}

test("a literal name match keeps the bands the server had before fuzzy matching: exact, name, description", () => {
  const query = prepareSearchEntityQuery("Ops", "#");
  assert.equal(matchSearchEntity(query, { names: ["ops"] })?.band, SEARCH_ENTITY_BAND.exactName);
  assert.equal(matchSearchEntity(query, { names: ["ops-alerts"] })?.band, SEARCH_ENTITY_BAND.name);
  assert.equal(matchSearchEntity(query, { names: ["platform"], description: "On-call ops" })?.band, SEARCH_ENTITY_BAND.description);
  assert.equal(matchSearchEntity(query, { names: ["o-p-s"] })?.band, SEARCH_ENTITY_BAND.fuzzyName);
  assert.equal(matchSearchEntity(query, { names: ["platform"] }), null);
});

test("a blank query (or only the sigil) finds nothing", () => {
  assert.equal(matchSearchEntity(prepareSearchEntityQuery("  # ", "#"), { names: ["general"] }), null);
  assert.equal(matchSearchEntity(prepareSearchEntityQuery("@", "@"), { names: ["alice"] }), null);
});

test("a symbol-only name still matches its literal text", () => {
  assert.equal(matchSearchEntity(prepareSearchEntityQuery("!!", "#"), { names: ["!!!"] })?.band, SEARCH_ENTITY_BAND.name);
});
