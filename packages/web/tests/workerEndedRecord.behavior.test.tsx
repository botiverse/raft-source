// Worker observability, step 4 (Kirby, Tenny 2026-11-25): a Worker's ended
// record (`system_subtype` `worker.ended`, empty metadata) in its task
// conversation is an event row, its time and the stored text on one line,
// which opens to the whole text: no card, no mention link, no timeline link.
// A system message without the subtype stays the plain one-line row.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import "./helpers/domSetup";
import { TestIntlProvider } from "./helpers/intl";
import MessageItem from "../src/components/message/MessageItem";
import { useAuthStore } from "../src/store/authStore";
import type { User } from "../src/store/authStore";
import type { Message } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";

const flag = vi.hoisted(() => ({ on: true }));
vi.mock("../src/store/serverFeatureFlags", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useServerFeatureFlag: (key: string) => ({ resolved: true, enabled: key === "worker_v1" ? flag.on : false, state: "disabled", variant: null }),
}));

beforeEach(() => {
  flag.on = true;
  useAuthStore.setState({ user: { id: "user-alice", name: "alice", displayName: "Alice" } as User, initialized: true, loading: false });
  useServerStore.setState({ current: { id: "server-1", name: "Server", slug: "server", role: "member" } as Server, members: [] });
});
afterEach(() => cleanup());

const TEXT = "Worker w3 of @Sage finished (ran 47m): PR opened, waiting on @alice · 1 message handed back to @Sage";

function mount(extra: Record<string, unknown>, locale?: "en" | "zh-cn") {
  const message = {
    id: "system-ended-1",
    channelId: "task-conversation",
    senderType: "agent",
    senderId: "agent-sage",
    messageType: "system",
    content: TEXT,
    createdAt: "2026-11-25T10:00:00.000Z",
    actionMetadata: {},
    ...extra,
  } as unknown as Message;
  return render(
    <MemoryRouter>
      <TestIntlProvider locale={locale}>
        <MessageItem message={message} mentionMap={new Map()} channels={[]} hideThreadActions />
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("worker.ended: one event line that opens to its whole text, no link in it", () => {
  const view = mount({ systemSubtype: "worker.ended", countsUnread: false });
  const row = view.container.querySelector("#message-system-ended-1");
  expect(row).toBeTruthy();
  const toggle = screen.getByTestId("worker-ended-record-toggle");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toContain(TEXT);
  fireEvent.click(toggle);
  expect(screen.getByTestId("worker-ended-record-toggle").getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("worker-ended-record-text").textContent).toBe(TEXT);
  expect(row!.querySelectorAll("a").length).toBe(0);
  expect(screen.queryAllByText("Open timeline").length).toBe(0);
});

test("a system message without the subtype stays the plain line", () => {
  const view = mount({});
  expect(screen.queryAllByTestId("worker-ended-record").length).toBe(0);
  expect(view.container.querySelector("#message-system-ended-1")!.textContent).toContain(TEXT);
});

test("flag off: a worker.ended message is the plain system line as before", () => {
  flag.on = false;
  const view = mount({ systemSubtype: "worker.ended", countsUnread: false });
  expect(screen.queryAllByTestId("worker-ended-record").length).toBe(0);
  expect(view.container.querySelector("#message-system-ended-1")!.textContent).toContain(TEXT);
});

// An older migration starter notice (#proj-mobile:#644): English, Chinese and
// the support ref in one body, no metadata. The row shows one language.
const MIGRATION_EN = "Migration completed: Ada moved from Old Box to New Box, in 16 minutes.";
const MIGRATION_ZH = "迁移完成：Ada 已从 Old Box 迁移到 New Box，用时16分钟。";
const MIGRATION = { content: [MIGRATION_EN, MIGRATION_ZH, "Migration support ref / 迁移支持编号: mig_7Kq2"].join("\n"), systemSubtype: "agent.migration_completed_starter_notice" };

test("a legacy bilingual migration notice shows only the reader's language", () => {
  const zh = mount(MIGRATION, "zh-cn").container.querySelector("#message-system-ended-1")!.textContent!;
  expect(zh).toContain(MIGRATION_ZH);
  expect(zh).toContain("迁移支持编号：mig_7Kq2");
  expect(zh).not.toContain("Migration");
  cleanup();
  const en = mount(MIGRATION, "en").container.querySelector("#message-system-ended-1")!.textContent!;
  expect(en).toContain(MIGRATION_EN);
  expect(en).toContain("Migration support ref: mig_7Kq2");
  expect(en).not.toMatch(/[\u4e00-\u9fff]/u);
});

test("a body that is not exactly that shape is shown as stored", () => {
  const content = [MIGRATION_EN, MIGRATION_ZH, "Support ref: mig_7Kq2"].join("\n");
  const text = mount({ ...MIGRATION, content }, "zh-cn").container.querySelector("#message-system-ended-1")!.textContent!;
  expect(text).toContain(MIGRATION_EN);
  expect(text).toContain(MIGRATION_ZH);
});
