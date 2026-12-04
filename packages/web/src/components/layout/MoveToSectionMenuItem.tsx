import { useCallback } from "react";
import { Check, FolderInput } from "lucide-react";
import { ContextMenuItem } from "@botiverse/raft-ui";
import type { SidebarCustomSection } from "../../store/sidebarSections";

export function MoveToSectionMenuItem({ section, current, onMove }: {
  section: SidebarCustomSection;
  current: boolean;
  onMove: (sectionId: string) => void;
}) {
  const move = useCallback(() => onMove(section.id), [onMove, section.id]);
  return (
    <ContextMenuItem onClick={move}>
      <FolderInput />
      <span className={current ? "flex min-w-0 flex-1 items-center gap-1 font-bold" : "flex min-w-0 flex-1 items-center gap-1"}>
        {section.emoji && <span aria-hidden>{section.emoji}</span>}
        <span className="truncate">{section.name}</span>
      </span>
      {current ? <span aria-hidden className="flex shrink-0"><Check className="size-4" /></span> : null}
    </ContextMenuItem>
  );
}
