import { sharedModule } from "../../../boot/sharedModule";

// The view's chunk: Sprout's renderer and the chart. Not a deferredModule,
// whose chunks everyone fetches in the background: with message_gen_ui_v0 off
// nobody downloads it. With the flag on it is fetched after the first screen
// (messageUiPrefetch.ts), or when a message with a view is drawn before that
// (MessageUiSlot). Sprout's sandbox (@sprout-build/core, QuickJS) is
// a further chunk, fetched when a reader first interacts with a view.
export const loadMessageUiBody = sharedModule(() => import("./MessageUiBody").then((mod) => ({ default: mod.MessageUiBody })));
