import assert from "node:assert/strict";
import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import type { MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import { createIntl } from "react-intl";

import { en } from "../src/i18n/messages/en";
import type { Locale } from "../src/i18n/locale";
import { SUPPORTED_LOCALES } from "../src/i18n/locale";

// The sidebar's multi-select mode (task #376) is said in every display
// language: each catalog has all of its strings, they parse, take the same
// values as the English, and their counts read for 0, 1 and many.

const MESSAGES = Object.fromEntries(await Promise.all(SUPPORTED_LOCALES.map(async (locale) => {
  const module = await import(`../src/i18n/messages/${locale}.ts`) as Record<string, Record<string, string>>;
  return [locale, Object.values(module)[0]] as const;
}))) as Record<Locale, Record<string, string>>;

const PREFIX = "layout.sidebar.selection.";
const ids = Object.keys(en).filter((id) => id.startsWith(PREFIX));
const english = en as Record<string, string>;

function placeholders(elements: MessageFormatElement[], found = new Set<string>()): string[] {
  for (const element of elements) {
    if (element.type === TYPE.argument || element.type === TYPE.plural || element.type === TYPE.select) found.add(element.value);
    if (element.type === TYPE.plural || element.type === TYPE.select) {
      for (const option of Object.values(element.options)) placeholders(option.value, found);
    }
  }
  return [...found].sort();
}

test("the mode's strings exist in English", () => {
  assert.ok(ids.length >= 18, `expected the multi-select strings, found ${ids.length}`);
});

for (const locale of SUPPORTED_LOCALES) {
  test(`${locale} has every multi-select string, with the English one's values`, () => {
    for (const id of ids) {
      const message = MESSAGES[locale][id];
      assert.equal(typeof message, "string", `${locale} lacks ${id}`);
      assert.deepEqual(placeholders(parse(message)), placeholders(parse(english[id])), `${locale} ${id} takes other values than en`);
    }
  });

  test(`${locale} says a move, a leave and a mark-as-read for 0, 1 and many`, () => {
    const intl = createIntl({ locale, messages: MESSAGES[locale] });
    const say = (id: string, values: Record<string, string | number>) => intl.formatMessage({ id: `${PREFIX}${id}` }, values);
    for (const count of [0, 1, 2, 5, 54]) {
      for (const skipped of [0, 1, 3]) {
        const moved = say("moved", { count, skipped, section: "GTM" });
        assert.ok(moved.includes("GTM"), `${locale} moved: ${moved}`);
        assert.ok(!/[{}#]/.test(moved), `${locale} moved leaves ICU syntax: ${moved}`);
      }
      for (const id of ["movedHome", "markedRead", "leaveTitle", "leaveConfirm", "leaveSkipped", "sectionSelected"]) {
        const text = say(id, { count });
        assert.ok(text.length > 0 && !/[{}#]/.test(text), `${locale} ${id}: ${text}`);
      }
      const left = say("left", { count, failed: count === 0 ? 2 : 0 });
      assert.ok(!/[{}#]/.test(left), `${locale} left: ${left}`);
      const leaving = say("leaveMessage", { names: "alpha", more: count });
      assert.ok(leaving.includes("alpha") && !/[{}#]/.test(leaving), `${locale} leaveMessage: ${leaving}`);
    }
  });
}
