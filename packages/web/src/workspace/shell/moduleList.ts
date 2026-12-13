/**
 * The tab modules the shell opens tabs for (tabModule.ts). Registration
 * happens here only, in the shell's lazy chunk: nothing on the boot path
 * registers a module, and the chunk is fetched only when the shell is shown
 * (with `workspace_tabs_v0` on; docs/frontend/boot-bundle.md).
 *
 * - page (an App or a web page): features/webPreview/pageTabModule.tsx, which
 *   registers on import;
 * - Artifact: apps/artifacts (its public entry), `ensureArtifactTabModule`;
 * - task: components/task/taskTab/taskTabModule.tsx, `registerTaskTabModule`;
 * - thread: features/thread/threadTab/threadTabModule.tsx, `registerThreadTabModule`;
 * - file: components/message/fileTab/fileTabModule.tsx, `registerFileTabModule`;
 * - panel (a channel's Tasks and Files): workspace/panelTab/panelTabModule.tsx, `registerPanelTabModule`;
 * - the New tab: workspace/newTab/newTabModule.tsx, `registerNewTabModule`.
 */
import "../../features/webPreview/pageTabModule";
import { ensureArtifactTabModule } from "../../apps/artifacts";
import { registerFileTabModule } from "../../components/message/fileTab/fileTabModule";
import { registerTaskTabModule } from "../../components/task/taskTab/taskTabModule";
import { registerThreadTabModule } from "../../features/thread/threadTab/threadTabModule";
import { registerNewTabModule } from "../newTab/newTabModule";
import { registerPanelTabModule } from "../panelTab/panelTabModule";

ensureArtifactTabModule();
registerTaskTabModule();
registerThreadTabModule();
registerFileTabModule();
registerPanelTabModule();
registerNewTabModule();
