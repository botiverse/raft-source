// Generated views (docs/contracts/message-gen-ui.md): which messages the web
// draws a view under. The view is `actionMetadata` of a message whose kind is
// `message-ui`, read by shape every time it arrives. The message's text is
// always drawn as text; this only says what goes under it.

import { MESSAGE_UI_REGISTRY_VERSION, isMessageUiKind, isMessageUiMetadata } from "@botiverse/raft-shared";
import type { MessageUiMetadata } from "@botiverse/raft-shared";

export type ReadMessageUi =
  /** A view this client draws. */
  | { kind: "view"; metadata: MessageUiMetadata }
  /** A view this client can't draw: a newer version of the stored shape, or components of another registry. */
  | { kind: "unsupported" };

// By the metadata object: a message's row keeps its object until it changes.
const cache = new WeakMap<object, ReadMessageUi>();
const UNSUPPORTED: ReadMessageUi = { kind: "unsupported" };

/** What to draw under the text of a message with this `actionMetadata`; null: nothing (not a generated view). */
export function readMessageUi(actionMetadata: unknown): ReadMessageUi | null {
  if (!isMessageUiKind(actionMetadata)) return null;
  const key = actionMetadata as object;
  const cached = cache.get(key);
  if (cached) return cached;
  const read: ReadMessageUi = isMessageUiMetadata(actionMetadata) && actionMetadata.registryVersion === MESSAGE_UI_REGISTRY_VERSION
    ? { kind: "view", metadata: actionMetadata }
    : UNSUPPORTED;
  cache.set(key, read);
  return read;
}
