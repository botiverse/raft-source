import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import { test } from "vitest";

import { SUPPORTED_LOCALES } from "../src/i18n/locale";
import type { Locale } from "../src/i18n/locale";
import { en } from "../src/i18n/messages/en";
import { es } from "../src/i18n/messages/es";
import { ja } from "../src/i18n/messages/ja";
import { ko } from "../src/i18n/messages/ko";
import { ptBr } from "../src/i18n/messages/pt-br";
import { ru } from "../src/i18n/messages/ru";
import { zhCn } from "../src/i18n/messages/zh-cn";
import { zhTw } from "../src/i18n/messages/zh-tw";
import { attachmentsOnlyPlaceholdersFor, bridgedTextBesideFiles, isAttachmentsOnlyPlaceholder, messageTextBesideAttachments } from "@botiverse/raft-shared";

// The composer stores its sender's rendering of attachmentsOnlyBody as an
// attachments-only message's content. Whatever the viewer's language, a
// placeholder stored in any locale is recognised.

const CATALOGS: Record<Locale, Partial<Record<string, string>>> = {
  en, es, "pt-br": ptBr, ru, ko, ja, "zh-cn": zhCn, "zh-tw": zhTw,
};

test("every locale's attachments-only placeholder, for any count, is recognised", () => {
  for (const locale of SUPPORTED_LOCALES) {
    const source = CATALOGS[locale]["message.composer.attachmentsOnlyBody"];
    assert.ok(source, `${locale} has the placeholder message`);
    const intl = createIntl({ locale, messages: { placeholder: source } });
    for (let count = 1; count <= 30; count += 1) {
      const rendered = intl.formatMessage({ id: "placeholder" }, { count });
      assert.equal(isAttachmentsOnlyPlaceholder(rendered), true, `${locale} ${count}: ${rendered}`);
      // The bridges' exact form (shared, no catalogs) is the catalog's own rendering for this count.
      assert.ok(attachmentsOnlyPlaceholdersFor(count).includes(rendered), `bridge form ${locale} ${count}: ${rendered}`);
      assert.equal(bridgedTextBesideFiles(rendered, count), "", `${locale} ${count}`);
    }
  }
});

test("words are never taken for the placeholder", () => {
  for (const content of [
    "", "1 attachment", "[1 attachment] see above", "see [1 attachment]", "[attachment]", "[a attachment]",
    "1 个附件", "[1 个附件] 看这个", "[x]", "[1 attachments are here]",
  ]) {
    assert.equal(isAttachmentsOnlyPlaceholder(content), false, content);
  }
  assert.equal(isAttachmentsOnlyPlaceholder(null), false);
  assert.equal(isAttachmentsOnlyPlaceholder(" [2 attachments] \n"), true, "surrounding whitespace is not words");
});

test("the placeholder is dropped only beside attachments", () => {
  assert.equal(messageTextBesideAttachments("[1 attachment]", 1), "");
  assert.equal(messageTextBesideAttachments("[3 个附件]", 3), "");
  assert.equal(messageTextBesideAttachments("[1 attachment]", 0), "[1 attachment]", "no attachments: the text is what was written");
  assert.equal(messageTextBesideAttachments("[1 attachment]", undefined), "[1 attachment]");
  assert.equal(messageTextBesideAttachments("Here is the mock", 2), "Here is the mock");
});

test("the IM bridges drop it only for exactly the files it counts (peng #18182)", () => {
  assert.equal(bridgedTextBesideFiles("[1 attachment]", 1), "");
  assert.equal(bridgedTextBesideFiles(" [2 个附件] ", 2), "");
  assert.equal(bridgedTextBesideFiles("[2 attachments]", 1), "[2 attachments]", "a count the composer would not write");
  assert.equal(bridgedTextBesideFiles("[1 attachment]", 0), "[1 attachment]");
  assert.equal(bridgedTextBesideFiles("see [1 attachment]", 1), "see [1 attachment]");
  assert.equal(bridgedTextBesideFiles("[01 attachment]", 1), "[01 attachment]", "a spelling the composer never writes");
  assert.equal(bridgedTextBesideFiles("[1 attachments]", 1), "[1 attachments]");
  assert.equal(bridgedTextBesideFiles("[1 attachment]", 2), "[1 attachment]");
  assert.equal(bridgedTextBesideFiles("[5 вложений]", 5), "");
  assert.equal(bridgedTextBesideFiles("[5 вложения]", 5), "[5 вложения]");
});
