import { registerTabModule } from "../../workspace/tabModule";
import type { TabModule } from "../../workspace/tabModule";
import {
  ArtifactTabContentSlot,
  ArtifactTabProvider,
  ArtifactTabToolRowSlot,
} from "./ArtifactTabModuleShell";
import {
  useArtifactTabAvailability,
  useArtifactTabBackground,
  useArtifactTabHasToolRow,
  useArtifactTabLabel,
  useArtifactTabNew,
} from "./artifactTabContext";

/**
 * Artifact workspace tab module (#proj-workspace:#476, contract `workspace/tabModule.ts`):
 * - Identity: `artifactId` (versions, files, and comment targets live inside the single tab).
 * - ToolRow: reuses today's `ArtifactViewer` header bar (`ArtifactTabToolRow`, omitting title,
 *   expand/close ×, and legacy column moves); `objectMenu` omitted so the row owns its single ⋯.
 * - Background: `fixed` for Porthole-framed kinds (HTML/Markdown/PDF), `inline` for drawn kinds.
 * - Unread: comment count (or newer-version dot) while hidden; cleared automatically on `tab.visible`.
 * - Escape & focus: `registerEscape` closes one inner layer per press without clearing drafts;
 *   Porthole `onPress` -> `focusPane`, unconsumed `onEscape` -> `forwardEscape`.
 */
export const artifactTabModule: TabModule<"artifact"> = {
  key: (ref) => ref.artifactId.trim(),
  Provider: ArtifactTabProvider,
  useLabel: useArtifactTabLabel,
  ToolRow: ArtifactTabToolRowSlot,
  useHasToolRow: useArtifactTabHasToolRow,
  useNew: useArtifactTabNew,
  useAvailability: useArtifactTabAvailability,
  useBackground: useArtifactTabBackground,
  Content: ArtifactTabContentSlot,
};

let registered = false;

/**
 * Ensures the `"artifact"` workspace tab module is registered with `workspace/tabModule`.
 * Idempotent (registers once per module lifecycle) and called from the workspace shell's module list
 * (`workspace/shell/moduleList.ts`, its lazy chunk) so barrel side-effect elimination
 * (`pureWebBarrelsWithoutSideEffectsPlugin`) can never tree-shake it.
 */
export function ensureArtifactTabModule(): void {
  if (registered) return;
  registered = true;
  registerTabModule("artifact", artifactTabModule);
}

ensureArtifactTabModule();
