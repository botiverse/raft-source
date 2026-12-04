import { FileText } from "lucide-react";
import type { ArtifactKind } from "@botiverse/raft-shared";

import { ObjectWindowFrameBar } from "../../features/objectWindows";
import { artifactKindIcon } from "./ArtifactCardParts";

/**
 * An Artifact object window's frame bar (#337, raft-design "Raft Chat › 桌面应用 › 在独立窗口里打开的对象"; xxchan
 * and Kirby's direction A): delegates to the shared `ObjectWindowFrameBar` with the Artifact's kind icon and title.
 */
export function ArtifactWindowFrameBar({ title, kind }: { title: string | null; kind: ArtifactKind | null }) {
  return (
    <ObjectWindowFrameBar
      icon={kind ? artifactKindIcon(kind) : <FileText />}
      title={title}
      testId="artifact-window-frame-bar"
    />
  );
}
