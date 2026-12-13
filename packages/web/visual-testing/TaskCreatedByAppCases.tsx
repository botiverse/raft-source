import { useMemo } from "react";
import TaskProperties from "../src/components/task/TaskProperties";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useServerStore } from "../src/store/serverStore";
import type { Task } from "../src/store/taskStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// A task's properties when an App's Bot created it (#raft-feature-flag:#50, Kirby's Apps design): "Created by"
// reads the Bot's name, then the App badge, as on its messages. Under it, the same properties for a task a person
// created (no badge). The channel roster (`/channels/:id/members`) is the capture's to serve; without it the names
// fall back to handles. React only.

export const TASK_CREATED_BY_APP_CASE_IDS = ["components.task.created-by-app", "components.task.created-by-app.dark"] as const;
export type TaskCreatedByAppCaseId = (typeof TASK_CREATED_BY_APP_CASE_IDS)[number];

export function isTaskCreatedByAppCase(caseId: string): caseId is TaskCreatedByAppCaseId {
  return (TASK_CREATED_BY_APP_CASE_IDS as readonly string[]).includes(caseId);
}

const SERVER_ID = fixtureData.server.id;
const OWNER = fixtureData.humans.owner;
const BOT_ID = "visual-ffa-bot";
const CHANNEL_ID = "visual-ffa-tasks";

function task(taskNumber: number, title: string, createdBy: Pick<Task, "createdByType" | "createdById" | "createdByName">): Task {
  return {
    id: `visual-ffa-task-${taskNumber}`, messageId: `visual-ffa-anchor-${taskNumber}`, channelId: CHANNEL_ID, taskNumber, title, status: "todo",
    claimedByType: "user", claimedById: OWNER.id, claimedByName: OWNER.name,
    ...createdBy, createdAt: "2026-12-01T01:37:00.000Z", updatedAt: "2026-12-01T01:37:00.000Z",
  } as Task;
}

const BY_BOT = task(12, "`public_server_search_index_v0`：决定开不开，或删掉", { createdByType: "agent", createdById: BOT_ID, createdByName: "feature-flag-admin" });
const BY_PERSON = task(13, "整理 #raft-feature-flag 的置顶说明", { createdByType: "user", createdById: OWNER.id, createdByName: OWNER.name });

function primeStores() {
  useServerStore.setState({
    current: { id: SERVER_ID, name: fixtureData.server.name, avatarUrl: null, slug: fixtureData.server.slug, ownerId: OWNER.id, plan: "pro", role: "owner" },
    members: [],
  } as never);
  useAuthStore.setState({ user: { id: OWNER.id, name: OWNER.name, displayName: OWNER.displayName, email: OWNER.email } } as never);
  useAgentStore.setState({
    agents: [{
      id: BOT_ID, name: "feature-flag-admin", displayName: "Feature Flag Admin", avatarUrl: null, status: "active",
      managedByAppInstallId: "visual-ffa-install",
      managedByApp: { clientId: "slock-feature-flag-admin", name: "Feature Flag Admin", logoUrl: null, description: null, botStatusText: null },
    }],
    loading: false,
    loadAgents: async () => {},
  } as never);
}

export function TaskCreatedByAppCase({ caseId }: { caseId: TaskCreatedByAppCaseId }) {
  useMemo(() => primeStores(), []);
  return (
    <main className="min-h-dvh bg-layer-canvas font-display text-foreground">
      <div data-visual-case={caseId} className="flex w-[420px] flex-col gap-6 bg-layer-canvas p-5">
        <TaskProperties task={BY_BOT} createdAt={BY_BOT.createdAt} history={false} />
        <TaskProperties task={BY_PERSON} createdAt={BY_PERSON.createdAt} history={false} />
      </div>
    </main>
  );
}
