import { deferredDialog } from "../../boot/deferredUi";

/** ConnectYourServersDialog (and ConnectNewServerForm), kept out of the first download (boot/deferredUi). */
export const ConnectYourServersDialog = deferredDialog(() =>
  import("./ConnectYourServersDialog").then((m) => ({ default: m.ConnectYourServersDialog })),
);
