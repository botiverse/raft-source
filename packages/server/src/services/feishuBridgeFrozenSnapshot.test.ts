import assert from "node:assert/strict";
import { test } from "vitest";

import { feishuMentionSpans } from "./feishuBridgeFrozenSnapshot";

test("#82: an IM member's @ read at send keeps its recorded place only while the text there is still its label; it is never searched for", () => {
  const text = "请 @张三 看 @张三";
  const placed = [{ externalActorId: "ou_zhangsan0001", handle: "@张三", start: 2, end: 5 }];
  assert.deepEqual(feishuMentionSpans(text, [{ externalActorId: "ou_zhangsan0001", handleSnapshot: "@张三" }], placed), placed);
  // The text moved under the place (an edit): no span, and the label is not looked for elsewhere.
  assert.deepEqual(feishuMentionSpans(`x${text}`, [{ externalActorId: "ou_zhangsan0001", handleSnapshot: "@张三" }], placed), []);
  // A picked member from the web composer (no place, a bare handle) is still found as before.
  assert.deepEqual(feishuMentionSpans("hi @LiSi", [{ externalActorId: "ou_lisi00000001", handleSnapshot: "LiSi" }]),
    [{ externalActorId: "ou_lisi00000001", handle: "@LiSi", start: 3, end: 8 }]);
});
