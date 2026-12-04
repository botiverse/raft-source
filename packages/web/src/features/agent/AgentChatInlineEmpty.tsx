import { IconTile } from "@botiverse/raft-ui";
import type { ReactNode } from "react";

export function AgentChatInlineEmpty({ icon, title }: { icon: ReactNode; title: string }) {
  return (
    <div className="px-(--surface-inset) pb-4">
      <div className="flex items-center gap-3">
        <IconTile size="sm">{icon}</IconTile>
        <div className="min-w-0 text-callout font-semibold text-foreground-muted">{title}</div>
      </div>
    </div>
  );
}
