import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isTestPath } from "../scripts/testLocations";

// An action card (the rows at the end of a details page or panel: Stop agent,
// Leave channel, Delete channel) gives every row raft-ui ListRow's `action`, so
// every icon in it is 18px, a labelled lg button's icon (raft-design list-row.md
// "An action's risk"). The size used to follow the risk tone; when only Delete
// kept its red, the other rows went back to 20px beside an 18px Delete and
// nobody saw it (cindyz, #proj-raft-ui:305ded79).
//
// A file in ACTION_CARDS, or one that has a risk-toned or `action` ListRow, is
// an action card: every interactive ListRow in it must pass `action`. A row that is a place, not an
// action, belongs in another card (and another component).

const SRC = path.resolve(__dirname, "../src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith(".tsx") && !isTestPath(`src/${path.relative(SRC, full).split(path.sep).join("/")}`)) out.push(full);
  }
  return out;
}

/** The opening tags of `<ListRow …>`, read past `>` inside `{…}` (arrow functions) and inside strings. */
function listRowTags(source: string): { tag: string; line: number }[] {
  const tags: { tag: string; line: number }[] = [];
  const open = /<ListRow(?![\w.])/g;
  for (let match = open.exec(source); match; match = open.exec(source)) {
    let depth = 0;
    let quote: string | null = null;
    let end = source.length - 1;
    for (let i = match.index; i < source.length; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      else if (ch === ">" && depth === 0) {
        end = i;
        break;
      }
    }
    tags.push({ tag: source.slice(match.index, end + 1), line: source.slice(0, match.index).split("\n").length });
  }
  return tags;
}

/** The tag with its string literals emptied, so text in a label or a class never reads as a prop. */
function props(tag: string): string {
  return tag.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '""');
}

// Files whose rows are an action card even if no row says so: deleting `action`
// from a shared row helper must fail here, not turn the file into a non-card.
const ACTION_CARDS = ["features/agent/AgentActionRows.tsx", "features/channel/EditChannelDialog.tsx"];

const RISK = /\btone="(danger|warning)"/;
const ACTION = /\saction(?=\s|=\{true\}|\/?>)/;
const DISPLAY_ONLY = /\binteractive=\{false\}/;

describe("ListRow action cards", () => {
  it("every interactive row of an action card passes `action`", () => {
    const misses: string[] = [];
    for (const file of walk(SRC)) {
      const source = readFileSync(file, "utf8");
      if (!source.includes("<ListRow")) continue;
      const relative = path.relative(SRC, file).split(path.sep).join("/");
      const tags = listRowTags(source);
      const isCard = ACTION_CARDS.includes(relative)
        || tags.some(({ tag }) => RISK.test(tag) || ACTION.test(props(tag)));
      if (!isCard) continue;
      for (const { tag, line } of tags) {
        const own = props(tag);
        if (DISPLAY_ONLY.test(own) || ACTION.test(own)) continue;
        misses.push(`${relative}:${line}`);
      }
    }
    assert.deepEqual(misses, [], `ListRows in an action card without \`action\` (18px icon): ${misses.join(", ")}`);
  });
});
