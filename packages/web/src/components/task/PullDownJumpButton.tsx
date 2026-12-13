import { Button } from "@botiverse/raft-ui";
import { ChevronsUp } from "lucide-react";

import Tooltip from "../ui/Tooltip";

/**
 * The way back from a pull-down panel (raft-design conversation.md, Threads; tasks.md, Pulling the task head down;
 * artin, #proj-mobile:e5d7dd27): a `chevrons-up` icon button at the end of the panel's first line, the sender line of
 * a thread's message or the title row of a task's head. It closes the panel and scrolls back to where the
 * conversation starts. Always shown, not on hover only: it is what tells the reader the panel leads back, and the
 * keyboard's and a screen reader's way to do it. `chevrons-up`, not `arrow-up-to-line`, which reads as pinning to the
 * top (iconography.md, One meaning, one icon).
 */
export function PullDownJumpButton({ label, onClick, testId }: {
  /** Jump to this message (a thread) or Back to the top (a task). */
  label: string;
  onClick: () => void;
  testId: string;
}) {
  return (
    <Tooltip content={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        aria-label={label}
        onClick={onClick}
        className="-my-1 shrink-0"
        data-testid={testId}
      >
        <ChevronsUp aria-hidden />
      </Button>
    </Tooltip>
  );
}
