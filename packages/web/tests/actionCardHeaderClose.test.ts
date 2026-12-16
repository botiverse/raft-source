import assert from "node:assert/strict";
import { ACTION_CARD_SPEC_CLOSE_ID, actionCardMsg, buildActionCardSpec, withPlainCardClose } from "@botiverse/raft-shared";
import type { StoredActionCardAction } from "@botiverse/raft-shared";
import { HEADER_CLOSE_LABEL_KEY, hasRowCloseButton, headerCloseButtonId, isHeaderCloseButton } from "../src/components/actions/actionCardHeaderClose";
import type { ActionCardRenderedButton, ActionCardRenderedTree } from "../src/components/actions/ActionCardSpecRenderer";

// Which spec close is the header × (#triage:#838): `action.kind` close and the
// label Msg key actionCard.verb.closeCard, from the button's own fields; never
// its displayed text or its place in the row.

const button = (kind: string, key: string, en = "Close"): ActionCardRenderedButton =>
  ({ label: { key, text: { en } }, emphasis: "secondary", action: { kind } }) as unknown as ActionCardRenderedButton;

test("the header close is a close button labelled actionCard.verb.closeCard, whatever its text", () => {
  assert.equal(HEADER_CLOSE_LABEL_KEY, "actionCard.verb.closeCard");
  assert.equal(isHeaderCloseButton(button("close", "actionCard.verb.closeCard")), true);
  assert.equal(isHeaderCloseButton(button("close", "actionCard.verb.closeCard", "关闭")), true, "by its key, not its text");
  assert.equal(isHeaderCloseButton(button("close", "actionCard.assistantOwnerAction.form.decline", "Close")), false, "another close's label, even reading Close");
  assert.equal(isHeaderCloseButton(button("execute", "actionCard.verb.closeCard")), false, "a button that is not a close");
});

test("in a tree: the server's plain-card Close is found by its fields; a card without one keeps every close in the row", () => {
  const action = { type: "integration:register_app", name: "Reminder", clientKey: "reminder", returnUrl: "https://r.example/cb", homepageUrl: "https://r.example", scopes: ["identity:read"] } as StoredActionCardAction;
  const plain = buildActionCardSpec(action);
  const withClose = withPlainCardClose(plain);
  assert.equal(headerCloseButtonId(withClose.spec as ActionCardRenderedTree), ACTION_CARD_SPEC_CLOSE_ID);
  assert.equal(hasRowCloseButton(withClose.spec as ActionCardRenderedTree), false);
  assert.equal(headerCloseButtonId(plain.spec as ActionCardRenderedTree), null);

  // The same button under another id, or relabelled: found by its fields, or left in the row.
  const close = withClose.spec.elements[ACTION_CARD_SPEC_CLOSE_ID]!;
  const moved = { root: withClose.spec.root, elements: { ...withClose.spec.elements, other: close } } as ActionCardRenderedTree;
  delete (moved.elements as Record<string, unknown>)[ACTION_CARD_SPEC_CLOSE_ID];
  assert.equal(headerCloseButtonId(moved), "other");
  const relabelled = { root: withClose.spec.root, elements: { ...withClose.spec.elements, [ACTION_CARD_SPEC_CLOSE_ID]: { ...close, props: { ...(close.props as object), label: actionCardMsg("actionCard.assistantOwnerAction.form.decline") } } } } as ActionCardRenderedTree;
  assert.equal(headerCloseButtonId(relabelled), null);
  assert.equal(hasRowCloseButton(relabelled), true);
});
