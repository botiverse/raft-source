import assert from "node:assert/strict";
import { createIntl } from "react-intl";

import { en } from "../src/i18n/messages/en";
import { es } from "../src/i18n/messages/es";
import { ja } from "../src/i18n/messages/ja";
import { ko } from "../src/i18n/messages/ko";
import { ptBr } from "../src/i18n/messages/pt-br";
import { ru } from "../src/i18n/messages/ru";
import { zhCn } from "../src/i18n/messages/zh-cn";
import { zhTw } from "../src/i18n/messages/zh-tw";

// Task #proj-commercial:#25: the monthly upload limit's dialog lines say how
// often the limit refused this server's agents' uploads in the past 7 days
// (the billing summary's agentUploadQuotaBlocks7d); 0 says nothing more.

const KEYS = ["upgradeDialog.uploadQuota.hintUsedUp", "upgradeDialog.uploadQuota.hintFile", "upgradeDialog.uploadQuota.hintFiles"] as const;
const VALUES = { server: "Acme", monthly: "100 MB", remaining: "2 MB", date: "Dec 1", file: "deck.pdf", size: "8 MB", count: 3 };
const CATALOGS = { en, es, ja, ko, "pt-BR": ptBr, ru, "zh-CN": zhCn, "zh-TW": zhTw } as Record<string, Record<string, string>>;

function render(locale: string, key: string, agentTries: number): string {
  const intl = createIntl({ locale, messages: CATALOGS[locale]!, onError: (error) => { throw error; } });
  return intl.formatMessage({ id: key }, { ...VALUES, agentTries });
}

test("English: the count joins the used-up sentence, and follows the reset date as its own sentence for a file or files", () => {
  assert.equal(render("en", KEYS[0], 0), "Acme has used this month's 100 MB of uploads; it resets on Dec 1. Pro has no monthly limit.");
  assert.equal(render("en", KEYS[0], 1), "Acme has used this month's 100 MB of uploads, and your agents ran into this once in the past 7 days; it resets on Dec 1. Pro has no monthly limit.");
  assert.equal(render("en", KEYS[0], 6), "Acme has used this month's 100 MB of uploads, and your agents ran into this 6 times in the past 7 days; it resets on Dec 1. Pro has no monthly limit.");
  assert.equal(render("en", KEYS[1], 0), "deck.pdf is 8 MB, and Acme has 2 MB left of this month's 100 MB of uploads; it resets on Dec 1. Pro has no monthly limit.");
  assert.equal(render("en", KEYS[1], 6), "deck.pdf is 8 MB, and Acme has 2 MB left of this month's 100 MB of uploads; it resets on Dec 1. Your agents ran into this limit 6 times in the past 7 days. Pro has no monthly limit.");
  assert.equal(render("en", KEYS[2], 1), "Acme has 2 MB left of this month's 100 MB of uploads, not enough for these 3 files; it resets on Dec 1. Your agents ran into this limit once in the past 7 days. Pro has no monthly limit.");
});

test("every locale formats the three lines for 0, 1 and many, and only a count above 0 adds words", () => {
  for (const locale of Object.keys(CATALOGS)) {
    for (const key of KEYS) {
      const none = render(locale, key, 0);
      for (const tries of [1, 6]) {
        const counted = render(locale, key, tries);
        assert.ok(counted.length > none.length, `${locale} ${key} with ${tries}: no clause`);
        if (tries === 6) assert.ok(counted.includes("6"), `${locale} ${key}: the count is missing`);
      }
      assert.ok(!/agentTries|[{}]/.test(none), `${locale} ${key}: unformatted ICU left`);
    }
  }
});
