import { deferredModule } from "../../boot/deferredUi";

export const loadLinkCardActions = deferredModule(() => import("./LinkCardActions"));
