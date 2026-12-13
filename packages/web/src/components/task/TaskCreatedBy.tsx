import { useIntl } from "react-intl";
import AppBadge from "../agent/AppBadge";
import Tooltip from "../ui/Tooltip";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import { useAppBotAgent } from "../../store/agentStore";
import type { Task } from "../../store/taskStore";

/**
 * The task's "Created by" value: the creator's name, with the time in a tooltip when known. A task an
 * App's Bot created carries the App badge after the name, as the Bot's messages do (Kirby, Apps
 * design, #raft-feature-flag:#50).
 */
export function TaskCreatedBy({ task, name, createdAt }: {
  task: Pick<Task, "createdByType" | "createdById">;
  name: string;
  createdAt?: string;
}) {
  const appBot = useAppBotAgent(task.createdByType === "agent" ? task.createdById : null);
  const value = createdAt ? <TaskCreatedByWithTime name={name} createdAt={createdAt} /> : <span>{name}</span>;
  if (!appBot) return value;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5" data-testid="task-created-by">
      {value}
      <AppBadge className="shrink-0" appName={appBot.managedByApp?.name} botName={name} />
    </span>
  );
}

function TaskCreatedByWithTime({ name, createdAt }: { name: string; createdAt: string }) {
  const { formatMessage } = useIntl();
  const { formatMediumDateTime24 } = useTimeFormatter();
  const when = formatMediumDateTime24(createdAt);
  const label = formatMessage({ id: "task.properties.createdAtValue" }, { time: when });
  return (
    <Tooltip content={label}>
      <span data-testid="task-modal-created-at">
        {name}
        <time dateTime={createdAt} className="sr-only">{label}</time>
      </span>
    </Tooltip>
  );
}
