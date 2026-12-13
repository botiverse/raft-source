// agent:migrate_batch (#wg-agent-migration:#31): the card renders from its
// spec; Check and confirm opens the confirm page (AgentMigrationBatchDialog),
// which reads the batch, lists every move with its live checks, and confirms
// with the manifest hash it was shown (never mark-executed: the server marks
// the card). A BATCH_PRECHECK_FAILED refusal replaces the checks shown with the
// ones confirm ran and marks the failing move. While the batch runs, the done
// card keeps the frame's own View progress, which opens the page with Stop.
import "./helpers/domSetup";

import assert from "node:assert/strict";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { asServerId, buildActionCardPresentation, buildActionCardSpec } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardResult, StoredActionCardAction } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { ActionCard } from "../src/components/actions/ActionCard";
import type { AgentMigrationBatchPrecheck, AgentMigrationBatchView } from "../src/components/actions/agentMigrationBatchApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMachineStore } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import { resetServerFeatureFlagsForTests, resolveServerFeatureFlagsForTests } from "../src/store/serverFeatureFlags";
import { TestIntlProvider } from "./helpers/intl";

const SERVER_ID = asServerId("0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");
const CHANNEL_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const BATCH_ID = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60";
const AGENT_A = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const AGENT_B = "8a1b2c3d-4e5f-4607-8182-930415263748";
const SOURCE_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const TARGET_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const messageId = "message-1";
const HASH = "a".repeat(64);
const EXPIRES_AT = "2999-01-01T00:00:00.000Z";

const ACTION = {
  type: "agent:migrate_batch",
  batchId: BATCH_ID,
  items: [
    { agentId: AGENT_A, sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID, precheck: "pass" },
    { agentId: AGENT_B, sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID, precheck: "pass" },
  ],
  expiresAt: EXPIRES_AT,
} as StoredActionCardAction;

const names = { agents: { [AGENT_A]: "Kimi", [AGENT_B]: "Juno" }, computers: { [SOURCE_ID]: "hetzner-old", [TARGET_ID]: "hetzner-new" } };

function metadataFor(result?: ActionCardResult): ActionCardMetadata {
  return {
    kind: "action-card",
    state: result ? "executed" : "prepared",
    sourceServerId: SERVER_ID,
    confirmationVersion: 1,
    action: ACTION,
    ...(result ? { result, executedByUserName: "Martin", executedAt: "2026-11-29T10:51:00.000Z" } : {}),
    presentation: { ...buildActionCardPresentation(ACTION), card: buildActionCardSpec(ACTION, { names, ...(result ? { result } : {}) }) as never },
  };
}

const PASS = ["permission", "source_matches", "no_active_migration", "target_online", "source_online", "runtime", "workspace_size", "target_disk"]
  .map((check) => ({ check, status: "pass" }));

function precheck(diskFull = false): AgentMigrationBatchPrecheck {
  return {
    ok: !diskFull,
    checkedAt: "2026-11-29T10:50:00.000Z",
    items: [AGENT_A, AGENT_B].map((agentId, index) => ({
      index, agentId, sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID,
      ok: !(diskFull && index === 1),
      checks: PASS.map((check) => (diskFull && index === 1 && check.check === "target_disk"
        ? { check: "target_disk", status: "fail", code: "MIGRATION_TARGET_DISK_FULL", message: "hetzner-new has 2 GB free; these moves need 5 GB." }
        : check)),
    })) as AgentMigrationBatchPrecheck["items"],
  };
}

function batchView(state: AgentMigrationBatchView["batch"]["state"], itemStates: string[] = ["pending", "pending"]): AgentMigrationBatchView {
  return {
    batch: { id: BATCH_ID, state, manifestSha256: HASH, expiresAt: EXPIRES_AT, confirmedAt: state === "pending" ? null : "2026-11-29T10:51:00.000Z" },
    items: [AGENT_A, AGENT_B].map((agentId, index) => ({
      index, agentId, sourceMachineId: SOURCE_ID, targetMachineId: TARGET_ID,
      state: itemStates[index], failureCode: null, failureMessage: null,
    })) as AgentMigrationBatchView["items"],
    precheck: state === "pending" ? precheck() : null,
  };
}

type Post = { url: string; body: unknown };

function setup(meta: ActionCardMetadata, { view, confirm, stop, withdraw }: {
  view: AgentMigrationBatchView | (() => AgentMigrationBatchView);
  confirm?: () => unknown;
  stop?: () => unknown;
  withdraw?: () => unknown;
}) {
  const reads = { count: 0 };
  vi.spyOn(api, "get").mockImplementation(async (url: string) => {
    if (url === `/agent-migration-batches/${BATCH_ID}`) {
      reads.count += 1;
      return { data: typeof view === "function" ? view() : view };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  const posts: Post[] = [];
  vi.spyOn(api, "post").mockImplementation(async (url: string, body?: unknown) => {
    posts.push({ url, body });
    if (url.endsWith("/event")) return { data: {} };
    if (url.endsWith("/confirm")) return confirm ? confirm() : { data: { batchId: BATCH_ID, state: "running" } };
    if (url.endsWith("/stop")) return stop ? stop() : { data: { batchId: BATCH_ID, state: "running" } };
    if (url.endsWith("/withdraw")) return withdraw ? withdraw() : { data: { batchId: BATCH_ID, state: "cancelled" } };
    throw new Error(`unexpected POST ${url}`);
  });
  const { container } = render(
    <MemoryRouter initialEntries={["/s/acme/channel/general"]}>
      <TestIntlProvider>
        <ActionCard messageId={messageId} metadata={meta} channelId={CHANNEL_ID} />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  return { posts, container, reads };
}

function seedStores(role = "member") {
  useChannelStore.setState({ channels: [{ id: CHANNEL_ID, serverId: SERVER_ID, name: "general", type: "channel", joined: true, archivedAt: null }], dmChannels: [] } as never);
  useServerStore.setState({ current: { id: SERVER_ID, slug: "acme", name: "Acme", role }, members: [], billing: { plan: "pro" } } as never);
  useAuthStore.setState({ user: { id: "user-viewer" } } as never);
  useAgentStore.setState({ agents: [{ id: AGENT_A, name: "kimi", displayName: "Kimi" }, { id: AGENT_B, name: "juno", displayName: "Juno" }] } as never);
  useMachineStore.setState({ machines: [{ id: SOURCE_ID, name: "hetzner-old" }, { id: TARGET_ID, name: "hetzner-new" }] } as never);
  resolveServerFeatureFlagsForTests(SERVER_ID);
}

beforeEach(() => seedStores());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useChannelStore.setState(useChannelStore.getInitialState(), true);
  useServerStore.setState(useServerStore.getInitialState(), true);
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useAgentStore.setState(useAgentStore.getInitialState(), true);
  useMachineStore.setState(useMachineStore.getInitialState(), true);
  resetServerFeatureFlagsForTests();
});

const openButton = () => screen.queryByRole("button", { name: "Check and confirm" }) as HTMLButtonElement | null;
const move = (dialog: HTMLElement, index: number) => dialog.querySelector(`[data-batch-move='${index}']`) as HTMLElement;

test("Check and confirm opens the confirm page: every move with its checks; Confirm posts the hash it was shown", async () => {
  const { posts } = setup(metadataFor(), { view: batchView("pending") });
  const pressed = openButton();
  assert.ok(pressed && !pressed.disabled, "Check and confirm, enabled");
  fireEvent.click(pressed);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.ok(move(dialog, 1), "both moves listed"));
  assert.ok(within(move(dialog, 0)).getByText("Kimi"));
  assert.ok(within(move(dialog, 1)).getByText("hetzner-old → hetzner-new"));
  assert.equal(move(dialog, 0).querySelectorAll("[data-batch-check-status='pass']").length, 8, "each check, passed");
  const confirm = within(dialog).getByTestId("agent-migration-batch-confirm") as HTMLButtonElement;
  assert.equal(confirm.textContent, "Confirm 2 moves");
  assert.equal(confirm.disabled, false);
  fireEvent.click(confirm);
  await waitFor(() => assert.ok(posts.some(({ url }) => url.endsWith("/confirm"))));
  assert.deepEqual(posts.find(({ url }) => url.endsWith("/confirm"))?.body, { manifestSha256: HASH });
  assert.equal(posts.some(({ url }) => url.endsWith("/mark-executed")), false, "the server marks the card, not the web");
});

test("409 BATCH_PRECHECK_FAILED: the checks confirm ran replace the ones shown, the failing move marked, Confirm off", async () => {
  const refused = Object.assign(new Error("409"), { response: { status: 409, data: {
    code: "BATCH_PRECHECK_FAILED", error: "Some moves of this batch cannot run now; see which ones and fix them, or ask for a new card without them.",
    details: { precheck: precheck(true) },
  } } });
  setup(metadataFor(), { view: batchView("pending"), confirm: () => Promise.reject(refused) });
  fireEvent.click(openButton()!);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  const confirm = await within(dialog).findByTestId("agent-migration-batch-confirm") as HTMLButtonElement;
  await waitFor(() => assert.equal(confirm.disabled, false));
  fireEvent.click(confirm);
  await waitFor(() => assert.equal(move(dialog, 1).getAttribute("data-batch-move-mark"), "danger"));
  assert.equal(move(dialog, 0).getAttribute("data-batch-move-mark"), "success", "the other move stays ready");
  assert.equal(move(dialog, 1).querySelector("[data-batch-check='target_disk']")?.getAttribute("data-batch-check-status"), "fail");
  assert.ok(within(move(dialog, 1)).getByText("hetzner-new has 2 GB free; these moves need 5 GB."));
  assert.ok(within(dialog).getByTestId("agent-migration-batch-notice").textContent?.includes("Some moves of this batch cannot run now"));
  assert.equal((within(dialog).getByTestId("agent-migration-batch-confirm") as HTMLButtonElement).disabled, true);
});

test("a running batch: the done card reads Running and keeps View progress, which opens the page with each move's state and Stop", async () => {
  const running = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "running" }, { state: "pending" }] } as ActionCardResult;
  const { posts, container } = setup(metadataFor(running), { view: batchView("running", ["running", "pending"]) });
  assert.ok(container.textContent?.includes("Running"), container.textContent ?? "");
  assert.ok(openButton() === null, "no spec button on a done card");
  const viewProgress = screen.getByRole("button", { name: "View progress" });
  fireEvent.click(viewProgress);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.equal(move(dialog, 0)?.getAttribute("data-batch-move-mark"), "information"));
  assert.ok(within(dialog).queryByTestId("agent-migration-batch-confirm") === null, "no Confirm once running");
  assert.ok(dialog.textContent?.includes("nothing after it starts"), "the stop note is shown while a move waits");
  fireEvent.click(within(dialog).getByTestId("agent-migration-batch-stop"));
  await waitFor(() => assert.ok(posts.some(({ url }) => url === `/agent-migration-batches/${BATCH_ID}/stop`)));
});

test("a running batch on its last move has no Stop and no stop note: nothing is left for Stop to hold back", async () => {
  const running = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "succeeded" }, { state: "running" }] } as ActionCardResult;
  setup(metadataFor(running), { view: batchView("running", ["succeeded", "running"]) });
  fireEvent.click(screen.getByRole("button", { name: "View progress" }));
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.equal(move(dialog, 1)?.getAttribute("data-batch-move-mark"), "information"));
  assert.ok(within(move(dialog, 0)).getByText("Moved"));
  assert.ok(within(dialog).queryByTestId("agent-migration-batch-stop") === null, "no Stop on the last move");
  assert.ok(!dialog.textContent?.includes("nothing after it starts"), "no stop note on the last move");
});

test("a guest gets no button to press", () => {
  seedStores("guest");
  setup(metadataFor(), { view: batchView("pending") });
  const pressed = openButton();
  assert.ok(pressed === null || pressed.disabled);
});

const refusedWith = (status: number, data: Record<string, unknown>) => Object.assign(new Error(String(status)), { response: { status, data } });

function onPhone<T>(run: () => Promise<T>): Promise<T> {
  const previous = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width"), media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return run().finally(() => { window.matchMedia = previous; });
}

test("409 BATCH_MANIFEST_STALE: the server's sentence, and its checks in place of the ones shown (no 'list changed')", async () => {
  const stale = precheck(true);
  stale.items[1]!.checks = stale.items[1]!.checks.map((check) => (check.check === "source_matches"
    ? { check: "source_matches", status: "fail", code: "BATCH_SOURCE_MISMATCH", message: "Juno is no longer on hetzner-old." }
    : check.check === "target_disk" ? { check: "target_disk", status: "pass" } : check));
  const refused = refusedWith(409, { code: "BATCH_MANIFEST_STALE", error: "An agent is no longer on the Computer the card names; ask for a new card.", details: { precheck: stale } });
  const { reads } = setup(metadataFor(), { view: batchView("pending"), confirm: () => Promise.reject(refused) });
  fireEvent.click(openButton()!);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  const confirm = await within(dialog).findByTestId("agent-migration-batch-confirm") as HTMLButtonElement;
  await waitFor(() => assert.equal(confirm.disabled, false));
  const readsBefore = reads.count;
  fireEvent.click(confirm);
  await waitFor(() => assert.equal(move(dialog, 1).querySelector("[data-batch-check='source_matches']")?.getAttribute("data-batch-check-status"), "fail"));
  assert.equal(move(dialog, 1).getAttribute("data-batch-move-mark"), "danger");
  assert.ok(within(dialog).getByTestId("agent-migration-batch-notice").textContent?.includes("no longer on the Computer the card names"));
  assert.ok(!dialog.textContent?.includes("list on this card changed"));
  assert.equal(reads.count, readsBefore, "the server's checks are used, no second read");
});

test("a pending batch the server sends without live checks is expired: Expired, its banner, Confirm off (whatever this browser's clock says)", async () => {
  setup(metadataFor(), { view: { ...batchView("pending"), precheck: null } });
  fireEvent.click(openButton()!);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await within(dialog).findByTestId("agent-migration-batch-expired");
  assert.equal(within(dialog).getByTestId("agent-migration-batch-state").textContent, "Expired");
  assert.equal((within(dialog).getByTestId("agent-migration-batch-confirm") as HTMLButtonElement).disabled, true);
});

test("cancelled reads Withdrawn when nobody confirmed it, Stopped when someone did", async () => {
  const withdrawn = { ...batchView("cancelled", ["skipped", "skipped"]) };
  withdrawn.batch = { ...withdrawn.batch, confirmedAt: null };
  const running = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "running" }, { state: "pending" }] } as ActionCardResult;
  let view = withdrawn;
  setup(metadataFor(running), { view: () => view });
  fireEvent.click(screen.getByRole("button", { name: "View progress" }));
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.equal(within(dialog).getByTestId("agent-migration-batch-state").textContent, "Withdrawn"));
  view = batchView("cancelled", ["succeeded", "skipped"]);
  // Refresh is an icon button at its own size, named "Refresh", not a text
  // button squashed to the state badge's height (B2, #proj-mobile:38e3d243).
  const refresh = within(dialog).getByRole("button", { name: "Refresh" });
  assert.ok(refresh === within(dialog).getByTestId("agent-migration-batch-refresh"), "Refresh is the named button");
  assert.ok(refresh.querySelector("svg"));
  assert.equal(refresh.textContent?.trim(), "");
  assert.ok(!refresh.className.includes("h-[22px]"), refresh.className);
  fireEvent.click(within(dialog).getByTestId("agent-migration-batch-refresh"));
  await waitFor(() => assert.equal(within(dialog).getByTestId("agent-migration-batch-state").textContent, "Stopped"));
});

test("workers_running warns: yellow, its line shown, Confirm still on", async () => {
  const view = batchView("pending");
  const message = "1 Worker is running: w1 (#eng:#7). Moving ends it and cuts off its unfinished turn; work left in its directory and messages it had not finished go with the agent to the new Computer.";
  view.precheck!.items[0]!.checks = [...view.precheck!.items[0]!.checks, { check: "workers_running", status: "warn", message }];
  setup(metadataFor(), { view });
  fireEvent.click(openButton()!);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.ok(move(dialog, 0)?.querySelector("[data-batch-check='workers_running']")));
  const row = move(dialog, 0).querySelector("[data-batch-check='workers_running']")!;
  assert.equal(row.getAttribute("data-batch-check-status"), "warn");
  assert.ok(row.textContent?.includes("Running Workers · warning"), row.textContent ?? "");
  assert.ok(row.textContent?.includes(message));
  assert.equal((screen.getByTestId("agent-migration-batch-confirm") as HTMLButtonElement).disabled, false);
});

test("a check name or state this page does not know is shown as sent, not a crash", async () => {
  const view = batchView("pending");
  view.precheck!.items[0]!.checks = [...view.precheck!.items[0]!.checks, { check: "gpu_free", status: "maybe" } as never];
  setup(metadataFor(), { view });
  fireEvent.click(openButton()!);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.ok(move(dialog, 0)?.querySelector("[data-batch-check='gpu_free']")));
  assert.ok(move(dialog, 0).textContent?.includes("gpu_free · maybe"));
});

test("on a phone (sheet) an admin can still withdraw: the button is the body's last item", async () => {
  seedStores("admin");
  await onPhone(async () => {
    const { posts } = setup(metadataFor(), { view: batchView("pending") });
    fireEvent.click(openButton()!);
    const dialog = await screen.findByTestId("agent-migration-batch-dialog");
    const withdraw = await within(dialog).findByTestId("agent-migration-batch-withdraw-sheet") as HTMLButtonElement;
    await waitFor(() => assert.equal(withdraw.disabled, false));
    fireEvent.click(withdraw);
    await waitFor(() => assert.ok(posts.some(({ url }) => url === `/agent-migration-batches/${BATCH_ID}/withdraw`)));
  });
});

test("a refused Stop reads the batch again and says why (it finished meanwhile)", async () => {
  const running = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "running" }, { state: "pending" }] } as ActionCardResult;
  let view = batchView("running", ["running", "pending"]);
  setup(metadataFor(running), {
    view: () => view,
    stop: () => {
      view = batchView("completed", ["succeeded", "succeeded"]);
      return Promise.reject(refusedWith(409, { code: "BATCH_NOT_RUNNING", error: "This batch is not running any more." }));
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "View progress" }));
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  const stop = await within(dialog).findByTestId("agent-migration-batch-stop") as HTMLButtonElement;
  await waitFor(() => assert.equal(stop.disabled, false));
  fireEvent.click(stop);
  await waitFor(() => assert.equal(within(dialog).getByTestId("agent-migration-batch-state").textContent, "Completed"));
  assert.ok(within(dialog).getByTestId("agent-migration-batch-notice").textContent?.includes("not running any more"));
  assert.ok(within(dialog).queryByTestId("agent-migration-batch-stop") === null, "no Stop once it finished");
});

test("a batch that stopped on a failure: the card header says so (warning), not a green Done", () => {
  const ended = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "stopped_on_failure", items: [{ state: "failed", failureCode: "MIGRATION_FAILED" }, { state: "skipped" }] } as ActionCardResult;
  const { container } = setup(metadataFor(ended), { view: batchView("stopped_on_failure", ["failed", "skipped"]) });
  assert.ok(container.textContent?.includes("Stopped after a failure"), container.textContent ?? "");
  assert.ok(!container.textContent?.includes("Done"), container.textContent ?? "");
});

// action-card.v1 schemaVersion 11: the result may hold View progress itself, an `open` of intent
// migrate_agent_batch_progress; the frame then draws none of its own, and the result's opens the same page.
function withResultProgress(meta: ActionCardMetadata): ActionCardMetadata {
  const card = structuredClone(meta.presentation!.card) as unknown as { result: { root: string; elements: Record<string, { children?: string[] }> } };
  card.result.elements.progress = { type: "Button", props: { label: { key: "actionCard.test.viewProgress", text: { en: "See progress" } }, action: { kind: "open", intent: "migrate_agent_batch_progress" } } } as never;
  const root = card.result.elements[card.result.root]!;
  root.children = [...(root.children ?? []), "progress"];
  return { ...meta, presentation: { ...meta.presentation!, card: card as never } };
}

test("a running batch whose result has its own View progress: the frame draws none, and the result's opens the page with each move's state", async () => {
  const running = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "running" }, { state: "pending" }] } as ActionCardResult;
  const { container, reads } = setup(withResultProgress(metadataFor(running)), { view: batchView("running", ["running", "pending"]) });
  assert.ok(container.querySelector("[data-action-card-frame-button='view-progress']") === null, "no frame button");
  assert.ok(screen.queryByRole("button", { name: "View progress" }) === null);
  const progress = screen.getByRole("button", { name: "See progress" });
  assert.equal(progress.getAttribute("data-action-card-button"), "open");
  fireEvent.click(progress);
  const dialog = await screen.findByTestId("agent-migration-batch-dialog");
  await waitFor(() => assert.equal(move(dialog, 0)?.getAttribute("data-batch-move-mark"), "information"));
  assert.ok(reads.count >= 1, "the page reads the batch");
  assert.ok(within(dialog).getByTestId("agent-migration-batch-stop"));
});

test("a guest reads a running batch's result without its View progress", () => {
  seedStores("guest");
  const running = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "running" }, { state: "pending" }] } as ActionCardResult;
  setup(withResultProgress(metadataFor(running)), { view: batchView("running", ["running", "pending"]) });
  assert.ok(screen.queryByRole("button", { name: "See progress" }) === null);
  assert.ok(screen.queryByRole("button", { name: "View progress" }) === null);
});
