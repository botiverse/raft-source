import assert from "node:assert/strict";

import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";
import { zhTw } from "../src/i18n/messages/zh-tw";

// A Computer's `creator` is its attacher (computers.attachedByUserId): labelled
// Attached by / 授权人 (#599), not the Agent profile's Creator.
test("Computer page labels its attacher Attached by (授权人), next to the shared Created label", () => {
  assert.equal(en["common.handle"], "@{name}");
  assert.equal(en["machine.detail.attachedBy"], "Attached by");
  assert.match(zhCn["machine.detail.created"], /创建/);
  assert.equal(zhCn["machine.detail.attachedBy"], "授权人");
  assert.match(zhCn["machine.detail.noAttacher"], /授权人/);
  assert.equal(zhTw["machine.detail.attachedBy"], "授權人");
  assert.equal(zhCn["common.handle"], "@{name}");
});
