import { deferredModule } from "../../boot/deferredUi";

export const loadTaskHandoffCard = deferredModule(() =>
  import("./TaskHandoffCard").then((mod) => ({ default: mod.TaskHandoffCard })),
);
