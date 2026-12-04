import { deferredModule } from "../../boot/deferredUi";

export const loadComposerFormatBar = deferredModule(() =>
  import("./ComposerFormatBar").then((mod) => ({ default: mod.ComposerFormatBar })),
);
