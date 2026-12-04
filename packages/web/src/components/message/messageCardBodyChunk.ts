import { deferredModule } from "../../boot/deferredUi";

export const loadMessageCardBody = deferredModule(() =>
  import("./MessageCardBody").then((mod) => ({ default: mod.MessageCardBody })),
);
