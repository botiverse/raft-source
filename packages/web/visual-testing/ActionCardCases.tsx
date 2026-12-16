import { useEffect, useState } from "react";
import { asServerId, withPlainCardClose, buildActionCardPresentation, buildActionCardSpec, buildPreparedRequestForms, buildQuestionAskCard, withActionCardForms } from "@botiverse/raft-shared";
import type { ActionCardMetadata, ActionCardResult, ActionCardSpecNames, PreparedRequestAction, QuestionAskAction, StoredActionCardAction } from "@botiverse/raft-shared";
import api from "../src/api/client";
import { ActionCard } from "../src/components/actions/ActionCard";
import { QUESTION_SUBMIT_UNDO_MS } from "../src/components/actions/questionSubmitUndo";
import type { McpConnectionAuthorizationView } from "../src/components/settings/mcpApps/mcpAppApi";
import { useAgentStore } from "../src/store/agentStore";
import { useAuthStore } from "../src/store/authStore";
import { useChannelStore } from "../src/store/channelStore";
import { useMachineStore } from "../src/store/machineStore";
import { useMessageStore } from "../src/store/messageStore";
import { useServerStore } from "../src/store/serverStore";

// Action cards for Kirby's review, the real ActionCard (`?case=…`).
//
// expired-agent: a card no one completed within its 30 days (#proj-apps:#40),
// as the web reads a card the server serves `expired` with its deadline
// (`expiresAt`). The case opens it (the visual suite clicks its toggle): Expired
// in grey, when it expired and what to do under the title, its facts, and no
// buttons.
//
// mcp-connect: a connect card waiting for a grant (#proj-apps:#41), for a viewer
// who manages the server: its title names the App and the agent, no notice, and
// the picker with its Grant in the ink border, no pink.
//
// mcp-connect-accounts: the same card with members' own accounts on (RFC 087 §7.1, design
// a-connect), for a server manager: "Which account Scout uses", the viewer's own account first and
// chosen, the shared account for all agents, then a new sign-in of each kind, and Allow.
//
// mcp-connect-ask-admin: a member with no account of their own, on an App that doesn't let members
// connect one: "Ask an admin…" and nothing to press.
//
// agent-create: a card to create an agent (#proj-apps:#41): its title names the
// agent to be, with no @.
//
// plan-upgrade-general: an agent's upgrade card with no named limit (#triage:#762):
// the agent's reason, then Raft's own line on what Pro lifts, and Upgrade to Pro.
//
// agent-migrate: an agent asks to be moved to another computer (agent:migrate,
// xxchan's v3 design): its title names the agent, the suggested computer as a
// plain field, the Reason, and Move agent in the ink border, no pink.
//
// agent-migrate-batch: an ops agent's batch of moves (agent:migrate_batch,
// #wg-agent-migration:#31) waiting for a person: one row per move with its
// check at prepare, and Check and confirm, which opens the confirm page (its
// GET answers here: the second move's target disk is short). And
// agent-migrate-batch-running: confirmed, the first move done, the second
// moving: Running in the header, the card open, and the frame's View progress.
// agent-migrate-batch-dialog (-running, -phone): the confirm page itself,
// opened by a click: the checks with Juno's target disk short, the blocked
// banner and Confirm off, Withdraw for the owner (in the footer; in a phone's
// sheet, the body's last item); running, each move's state and Stop.
//
// request-declined: a request card (request:prepare, RFC 085) Ava declined,
// as every client is served it (`expired`, result outcome `declined`;
// #triage:#700): folded, Declined in grey and "Ava declined. Nothing changed."
// under the title (who declined, which the badge can't say; Kirby,
// #proj-apps:#67), never a bare Expired.
//
// request-waiting (-phone): a request card for Wendy that Ava reads: Waiting in the header,
// "Waiting on Wendy to answer" in the action row, no Decide (#proj-raft-ui:#338); -phone at 390px.
//
// request-refused: a request card the route refused when Ava confirmed it: still
// open, its notice leads with the route's own sentence and ends with its code,
// for everyone who reads the card (#triage:#700; no "try again": a sentence the
// route's entry lets show is a fixed refusal), and Decide for another try.
//
// mcp-request-*: a connect card asking one person for their own account
// (`addressee`, #wg-apps-ux:#49 item 4, design acct-10), each also as `…-zh`
// (the same card; the case opens with `?lang=zh-CN`). The viewer is Ava.
// - mcp-request-open: asked of Ava: the card's line, Not now and Use my account.
// - mcp-request-waiting: asked of Wendy: Waiting in the header, "Waiting on Wendy to
//   answer" in the action row, no buttons (#proj-raft-ui:#338). -phone: in a 390px window.
// - mcp-request-confirm-other / -confirm-signin / -confirm-choose: Ava pressed
//   Use my account (the suite clicks it) and the server answered `confirm`:
//   Wendy's agent and Ava's one account; Wendy's agent and no account yet
//   (Sign in with Notion); Ava's own agent and two accounts to choose from.
// - mcp-request-granted / -declined: answered, folded, with Ava's own answer
//   read back ("You gave…", "Skipped · Don’t ask again").
// - mcp-request-expired: past its 24 hours: Expired, "This request has expired".
// - mcp-request-not-given: Ava pressed Use my account (the suite clicks it) and the server
//   answered `not_given` (#wg-apps-ux:#61): Scout already uses another member's own account.
//   The card stays open with its buttons; one neutral note in the action row says why.
//
// question-*: a question card (question:ask) and closing it without answering,
// each in English and, as `…-zh`, with Chinese content for `?lang=zh-CN`. The
// viewer is Ava; `&theme=dark` draws any of them dark.
// - question-open-closable: asked of Ava, on a server that offers closing
//   (`answererCanClose`): the × at the end of the header.
// - question-close-undo: the same card with its × pressed and the 1.5 s wait
//   held (the case never lets that timer start, and its close request never
//   answers): "Closed · Undo" where the × was, the options disabled.
// - question-closed: Wendy was asked and closed it, as a person's client is
//   served it (`expired` with `closedAt` and `closedBy`): Closed, "Wendy closed this question.".
// - question-open-not-closable: asked of Wendy; Ava reads it: no ×, Waiting in the header and
//   "Waiting on Wendy to answer" in the action row. question-waiting-phone (-zh): the same in a
//   390px window.
// - question-withdrawn: its agent took it back, to compare with question-closed.
// - question-past-deadline (-zh): asked of Ava a day ago and past its time (soft expiry, #triage:#763):
//   Expired in the header, still answerable, and a line that Scout gets the answer.
// - question-long-description: asked of Ava, a description at its limit (300
//   characters, #triage:#653) and four options, drawn in full (Kirby: no fold);
//   open it in a 390px window to see the first screen of a phone.
// - question-long-description-phone: the same in a 390px window.
// - question-description-sheet: three questions asked of Ava (a written answer among them: the sheet), each
//   with a description, the first at its limit: each under its own row on the card, before anyone answers
//   (#proj-raft-ui:#341). -phone: the same asked of Wendy, as Ava reads it, in a 390px window.
// - question-description-one-phone: one written question asked of Ava (the sheet), its description at its
//   limit under the title, over Answer Question, in a 390px window.
// - question-answered-description-phone: the question-description-sheet card answered by Ava, in a 390px window
//   (folded; the suite opens it): each question's description kept under its text, over what was answered.
// - question-long-options-sheet-zh: three questions asked of Ava (more than fit on the card: the sheet), the
//   first with an option too long for one line, as #triage:#812 reported; the suite
//   presses Answer, so the sheet is shot: every option is read in full, wrapped, its radio on its first line.
//   -phone: the same in a 390px window.
// - question-answered: Ava answered it with an option (folded, as a settled card starts; the suite opens it).
// - question-answered-many: three questions, answered with an option, her own words (Other…) and a written answer.

const EXPIRED_CASE = "components.action-card.expired-agent";
const MCP_CONNECT_CASE = "components.action-card.mcp-connect";
const MCP_ACCOUNTS_CASE = "components.action-card.mcp-connect-accounts";
const MCP_ASK_ADMIN_CASE = "components.action-card.mcp-connect-ask-admin";
const AGENT_CREATE_CASE = "components.action-card.agent-create";
// An agent's agent:create_external card (schemaVersion 15): the consent lines right above Create agent (one tap) and
// Edit or sign in myself (the dialog), no seat line; at 640px and in a 390px window.
const CREATE_EXTERNAL_CASE = "components.action-card.create-external-agent";
const CREATE_EXTERNAL_PHONE_CASE = "components.action-card.create-external-agent-phone";
const PLAN_UPGRADE_GENERAL_CASE = "components.action-card.plan-upgrade-general";
const AGENT_MIGRATE_CASE = "components.action-card.agent-migrate";
const AGENT_MIGRATE_BATCH_CASE = "components.action-card.agent-migrate-batch";
const AGENT_MIGRATE_BATCH_RUNNING_CASE = "components.action-card.agent-migrate-batch-running";
const AGENT_MIGRATE_BATCH_DIALOG_CASE = "components.action-card.agent-migrate-batch-dialog";
const AGENT_MIGRATE_BATCH_DIALOG_RUNNING_CASE = "components.action-card.agent-migrate-batch-dialog-running";
const AGENT_MIGRATE_BATCH_DIALOG_PHONE_CASE = "components.action-card.agent-migrate-batch-dialog-phone";
const REQUEST_DECLINED_CASE = "components.action-card.request-declined";
const REQUEST_REFUSED_CASE = "components.action-card.request-refused";
const REQUEST_WAITING_CASE = "components.action-card.request-waiting";
// Waiting on someone else in a 390px window (#proj-raft-ui:#338): the title keeps the header's width.
const REQUEST_WAITING_PHONE_CASE = "components.action-card.request-waiting-phone";
const QUESTION_WAITING_PHONE_CASE = "components.action-card.question-waiting-phone";
const QUESTION_WAITING_PHONE_ZH_CASE = "components.action-card.question-waiting-phone-zh";
const MCP_REQUEST_WAITING_PHONE_CASE = "components.action-card.mcp-request-waiting-phone";
const QUESTION_OPEN_CASE = "components.action-card.question-open-closable";
const QUESTION_UNDO_CASE = "components.action-card.question-close-undo";
const QUESTION_CLOSED_CASE = "components.action-card.question-closed";
const QUESTION_NOT_CLOSABLE_CASE = "components.action-card.question-open-not-closable";
const QUESTION_WITHDRAWN_CASE = "components.action-card.question-withdrawn";
// The same five with Chinese content, for `?lang=zh-CN`.
const QUESTION_OPEN_ZH_CASE = "components.action-card.question-open-closable-zh";
const QUESTION_UNDO_ZH_CASE = "components.action-card.question-close-undo-zh";
const QUESTION_CLOSED_ZH_CASE = "components.action-card.question-closed-zh";
const QUESTION_NOT_CLOSABLE_ZH_CASE = "components.action-card.question-open-not-closable-zh";
const QUESTION_WITHDRAWN_ZH_CASE = "components.action-card.question-withdrawn-zh";
const QUESTION_PAST_DEADLINE_CASE = "components.action-card.question-past-deadline";
const QUESTION_PAST_DEADLINE_ZH_CASE = "components.action-card.question-past-deadline-zh";
const QUESTION_LONG_CASE = "components.action-card.question-long-description";
const QUESTION_LONG_ZH_CASE = "components.action-card.question-long-description-zh";
const QUESTION_LONG_PHONE_CASE = "components.action-card.question-long-description-phone";
const QUESTION_DESCRIPTION_SHEET_CASE = "components.action-card.question-description-sheet";
const QUESTION_DESCRIPTION_SHEET_PHONE_CASE = "components.action-card.question-description-sheet-phone";
const QUESTION_DESCRIPTION_ONE_PHONE_CASE = "components.action-card.question-description-one-phone";
const QUESTION_ANSWERED_DESCRIPTION_PHONE_CASE = "components.action-card.question-answered-description-phone";
const QUESTION_LONG_OPTIONS_SHEET_ZH_CASE = "components.action-card.question-long-options-sheet-zh";
const QUESTION_LONG_OPTIONS_SHEET_PHONE_ZH_CASE = "components.action-card.question-long-options-sheet-phone-zh";
const QUESTION_ANSWERED_CASE = "components.action-card.question-answered";
const QUESTION_ANSWERED_ZH_CASE = "components.action-card.question-answered-zh";
const QUESTION_ANSWERED_MANY_CASE = "components.action-card.question-answered-many";
const QUESTION_ANSWERED_MANY_ZH_CASE = "components.action-card.question-answered-many-zh";
/** The account-request card's states, each in English and as `…-zh`. */
const MCP_REQUEST_STATES = ["open", "waiting", "confirm-other", "confirm-signin", "confirm-choose", "granted", "declined", "expired", "not-given"] as const;
type McpRequestState = (typeof MCP_REQUEST_STATES)[number];
const MCP_REQUEST_CASES = MCP_REQUEST_STATES.flatMap((state) => [`components.action-card.mcp-request-${state}`, `components.action-card.mcp-request-${state}-zh`] as const);
// A plain card (agent:create) with the server's Close (withPlainCardClose, as with PLAIN_CARD_CLOSE_BUTTON_ENABLED on):
// drawn as the header × (#triage:#838), its Undo wait, and the card a person closed (and in a 390px window:
// "Martin · <time>" stays together on the record line).
const PLAIN_CLOSE_OPEN_CASE = "components.action-card.plain-close-open";
const PLAIN_CLOSE_UNDO_CASE = "components.action-card.plain-close-undo";
const PLAIN_CLOSED_CASE = "components.action-card.plain-closed";
const PLAIN_CLOSED_PHONE_CASE = "components.action-card.plain-closed-phone";
export const ACTION_CARD_CASE_IDS = [
  PLAIN_CLOSE_OPEN_CASE, PLAIN_CLOSE_UNDO_CASE, PLAIN_CLOSED_CASE, PLAIN_CLOSED_PHONE_CASE,
  EXPIRED_CASE, MCP_CONNECT_CASE, MCP_ACCOUNTS_CASE, MCP_ASK_ADMIN_CASE, AGENT_CREATE_CASE, PLAN_UPGRADE_GENERAL_CASE, AGENT_MIGRATE_CASE,
  CREATE_EXTERNAL_CASE, CREATE_EXTERNAL_PHONE_CASE,
  AGENT_MIGRATE_BATCH_CASE, AGENT_MIGRATE_BATCH_RUNNING_CASE,
  AGENT_MIGRATE_BATCH_DIALOG_CASE, AGENT_MIGRATE_BATCH_DIALOG_RUNNING_CASE, AGENT_MIGRATE_BATCH_DIALOG_PHONE_CASE,
  REQUEST_DECLINED_CASE, REQUEST_REFUSED_CASE, REQUEST_WAITING_CASE,
  REQUEST_WAITING_PHONE_CASE, QUESTION_WAITING_PHONE_CASE, QUESTION_WAITING_PHONE_ZH_CASE, MCP_REQUEST_WAITING_PHONE_CASE,
  QUESTION_OPEN_CASE, QUESTION_OPEN_ZH_CASE, QUESTION_UNDO_CASE, QUESTION_UNDO_ZH_CASE, QUESTION_CLOSED_CASE, QUESTION_CLOSED_ZH_CASE,
  QUESTION_NOT_CLOSABLE_CASE, QUESTION_NOT_CLOSABLE_ZH_CASE, QUESTION_WITHDRAWN_CASE, QUESTION_WITHDRAWN_ZH_CASE,
  QUESTION_PAST_DEADLINE_CASE, QUESTION_PAST_DEADLINE_ZH_CASE,
  QUESTION_LONG_CASE, QUESTION_LONG_ZH_CASE, QUESTION_LONG_PHONE_CASE,
  QUESTION_DESCRIPTION_SHEET_CASE, QUESTION_DESCRIPTION_SHEET_PHONE_CASE, QUESTION_DESCRIPTION_ONE_PHONE_CASE, QUESTION_ANSWERED_DESCRIPTION_PHONE_CASE,
  QUESTION_LONG_OPTIONS_SHEET_ZH_CASE, QUESTION_LONG_OPTIONS_SHEET_PHONE_ZH_CASE,
  QUESTION_ANSWERED_CASE, QUESTION_ANSWERED_ZH_CASE, QUESTION_ANSWERED_MANY_CASE, QUESTION_ANSWERED_MANY_ZH_CASE,
  ...MCP_REQUEST_CASES,
] as const;
/** The cases whose × is pressed and whose Undo wait is held for the capture. */
const HELD_UNDO_CASES: readonly string[] = [QUESTION_UNDO_CASE, QUESTION_UNDO_ZH_CASE, PLAIN_CLOSE_UNDO_CASE];

const SERVER_ID = asServerId("0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9");
const CHANNEL_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const VIEWER_ID = "7c8d9e0f-1a2b-4c3d-8e5f-607182930415";
const HUMAN_ID = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f60";
const AGENT_ID = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6071";
const JUNO_ID = "8a1b2c3d-4e5f-4607-8182-930415263748";
const APP_ID = "4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f607182";
const MESSAGE_ID = "visual-action-card";
const COMPUTER_ID = "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293";
const OLD_COMPUTER_ID = "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829305";
const BATCH_ID = "9b2c3d4e-5f60-4718-8293-a4b5c6d7e8f0";

const EXPIRED_ACTION = {
  type: "channel:create", name: "launch-week", description: "Launch week", visibility: "private",
  initialHumans: [HUMAN_ID, VIEWER_ID], initialAgents: [AGENT_ID], draftHint: "You asked for a launch room before the release.",
} as StoredActionCardAction;

const MCP_CONNECT_ACTION = {
  type: "integration:connect_mcp", mcpServerId: APP_ID, agentId: AGENT_ID, reason: "login_required", revision: 1,
  draftHint: "I need Notion for the launch plan.",
} as StoredActionCardAction;

/** The card asking `asked` for their own Notion account; `expired`: past its 24 hours. */
function mcpRequestAction(asked: string, expired: boolean): StoredActionCardAction {
  return {
    type: "integration:connect_mcp", mcpServerId: APP_ID, agentId: AGENT_ID, reason: "login_required", revision: 1,
    addressee: { kind: "user", userId: asked }, expiresAt: expired ? "2026-11-29T09:41:00.000Z" : "2999-01-01T00:00:00.000Z",
  } as StoredActionCardAction;
}

const MCP_REQUEST_SUBJECT = { app: { id: APP_ID, name: "Notion" }, agent: { id: AGENT_ID, name: "Scout" }, agentIsYours: false, agentOwner: { userId: HUMAN_ID, displayName: "Wendy" } };
const OWN_SUBJECT = { ...MCP_REQUEST_SUBJECT, agentIsYours: true, agentOwner: { userId: VIEWER_ID, displayName: "Ava" } };
const AVA_NOTION = { connectionId: "7c8d9e0f-1a2b-4c3d-8e5f-607182930416", name: "Notion", label: "ava@acme.com" };
const AVA_WORK_NOTION = { connectionId: "8d9e0f1a-2b3c-4d4e-9f60-718293041527", name: "Notion", label: "ava@work.example" };
const CONFIRM = (subject: typeof MCP_REQUEST_SUBJECT, accounts: (typeof AVA_NOTION)[]) => ({ ...subject, outcome: "confirm", accounts, dataAccessSummary: null, tools: { count: 14, readOnlyCount: 9 } });

/** Per state: whom it asks, the served state, Ava's own view (GET), and what Use my account answers. */
const MCP_REQUEST: Record<McpRequestState, { asked: string; state: ActionCardMetadata["state"]; expired?: boolean; view?: object; use?: object }> = {
  "open": { asked: VIEWER_ID, state: "prepared" },
  "waiting": { asked: HUMAN_ID, state: "prepared" },
  "confirm-other": { asked: VIEWER_ID, state: "prepared", use: CONFIRM(MCP_REQUEST_SUBJECT, [AVA_NOTION]) },
  "confirm-signin": { asked: VIEWER_ID, state: "prepared", use: CONFIRM(MCP_REQUEST_SUBJECT, []) },
  "confirm-choose": { asked: VIEWER_ID, state: "prepared", use: CONFIRM(OWN_SUBJECT, [AVA_NOTION, AVA_WORK_NOTION]) },
  "granted": { asked: VIEWER_ID, state: "executed", view: { myAnswer: "granted", account: AVA_NOTION } },
  "declined": { asked: VIEWER_ID, state: "executed", view: { myAnswer: "declined" } },
  "expired": { asked: VIEWER_ID, state: "prepared", expired: true },
  "not-given": { asked: VIEWER_ID, state: "prepared", use: { ...MCP_REQUEST_SUBJECT, outcome: "not_given", reason: "uses_another_personal_account" } },
};

const mcpRequestState = (caseId: string): McpRequestState | null => {
  const match = /^components\.action-card\.mcp-request-(.+?)(-zh)?(-phone)?$/.exec(caseId);
  return match && (MCP_REQUEST_STATES as readonly string[]).includes(match[1]!) ? match[1] as McpRequestState : null;
};

function mcpRequestMetadata(state: McpRequestState): ActionCardMetadata {
  const entry = MCP_REQUEST[state];
  const action = mcpRequestAction(entry.asked, entry.expired === true);
  const result = entry.state === "executed" ? { kind: "mcp-connection", mcpServerId: APP_ID, agentId: AGENT_ID } as ActionCardResult : undefined;
  const names = { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" }, users: { [VIEWER_ID]: "ava", [HUMAN_ID]: "wendy" } };
  return {
    kind: "action-card", state: entry.state, sourceServerId: SERVER_ID, confirmationVersion: 1, requesterAgentId: AGENT_ID, action,
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, { requesterAgentId: AGENT_ID, names, ...(result ? { result } : {}) }) as never },
    ...(result ? { result, executedByUserId: entry.asked, executedByUserName: "Ava", executedAt: "2026-11-29T09:41:00.000Z" } : {}),
  };
}

const AGENT_CREATE_ACTION = {
  type: "agent:create", name: "Scribe", description: "Takes meeting notes.", draftHint: "You asked for a note taker.",
} as StoredActionCardAction;

const PLAN_UPGRADE_GENERAL_ACTION = {
  type: "plan:upgrade", reason: "Your team keeps running into Free limits this week; without upgrading, I can keep files under the size limit.",
} as StoredActionCardAction;

const AGENT_MIGRATE_ACTION = {
  type: "agent:migrate", agentId: AGENT_ID, suggestedComputer: COMPUTER_ID,
  draftHint: "My computer has been offline since 07:40, so I can't run tonight's eval. Mac mini is online.",
} as StoredActionCardAction;

const AGENT_MIGRATE_BATCH_ACTION = {
  type: "agent:migrate_batch", batchId: BATCH_ID, expiresAt: "2999-01-01T00:00:00.000Z",
  items: [
    { agentId: AGENT_ID, sourceMachineId: OLD_COMPUTER_ID, targetMachineId: COMPUTER_ID, precheck: "pass" },
    { agentId: JUNO_ID, sourceMachineId: OLD_COMPUTER_ID, targetMachineId: COMPUTER_ID, precheck: "fail", precheckCode: "MIGRATION_TARGET_DISK_FULL" },
  ],
  draftHint: "Draining hetzner-old before it is replaced on Friday.",
} as StoredActionCardAction;
const BATCH_NAMES = { agents: { [AGENT_ID]: "Scout", [JUNO_ID]: "Juno" }, computers: { [OLD_COMPUTER_ID]: "hetzner-old", [COMPUTER_ID]: "Mac mini" } };
const BATCH_RUNNING = { kind: "agent-migration-batch", batchId: BATCH_ID, state: "running", items: [{ state: "succeeded" }, { state: "running" }] } as ActionCardResult;

/** The confirm page's read of the batch (GET /agent-migration-batches/:id): `running`, or waiting with Juno's target disk short. */
function batchView(running: boolean) {
  const checks = ["permission", "source_matches", "no_active_migration", "target_online", "source_online", "runtime", "workspace_size", "target_disk"];
  return {
    batch: { id: BATCH_ID, state: running ? "running" : "pending", manifestSha256: "0".repeat(64), expiresAt: "2999-01-01T00:00:00.000Z", confirmedAt: running ? "2026-11-29T09:41:00.000Z" : null },
    items: [AGENT_ID, JUNO_ID].map((agentId, index) => ({
      index, agentId, sourceMachineId: OLD_COMPUTER_ID, targetMachineId: COMPUTER_ID, failureCode: null, failureMessage: null,
      state: running ? (index === 0 ? "succeeded" : "running") : "pending",
    })),
    precheck: running ? null : {
      ok: false,
      checkedAt: "2026-11-29T09:40:00.000Z",
      items: [AGENT_ID, JUNO_ID].map((agentId, index) => ({
        index, agentId, sourceMachineId: OLD_COMPUTER_ID, targetMachineId: COMPUTER_ID, ok: index === 0,
        checks: checks.map((check) => (index === 1 && check === "target_disk"
          ? { check, status: "fail", code: "MIGRATION_TARGET_DISK_FULL", message: "Mac mini has 3.1 GB free; the moves to it need 7.4 GB." }
          : { check, status: "pass" })),
      })),
    },
  };
}

function metadata(action: StoredActionCardAction, state: ActionCardMetadata["state"], names?: ActionCardSpecNames, result?: ActionCardResult): ActionCardMetadata {
  return {
    kind: "action-card",
    state,
    sourceServerId: SERVER_ID,
    confirmationVersion: 1,
    action,
    ...(result ? { result, executedByUserName: "Ava", executedAt: "2026-11-29T09:41:00.000Z" } : {}),
    presentation: { ...buildActionCardPresentation(action), card: buildActionCardSpec(action, { ...(names ? { names } : {}), ...(result ? { result } : {}) }) as never },
  };
}

const CREATE_EXTERNAL_ACTION = {
  type: "agent:create_external", name: "nightly-import", description: "Imports the nightly CRM export into the warehouse.",
  runBy: "proposer", channels: [CHANNEL_ID], draftHint: "You asked me to take over the nightly import.",
} as StoredActionCardAction;

/** The card as Scout proposed it: Scout runs the new agent and gets its login. */
function createExternalMetadata(): ActionCardMetadata {
  const names = { agents: { [AGENT_ID]: "scout" }, channels: { [CHANNEL_ID]: "launch" } };
  return {
    ...metadata(CREATE_EXTERNAL_ACTION, "prepared"),
    requesterAgentId: AGENT_ID,
    presentation: {
      ...buildActionCardPresentation(CREATE_EXTERNAL_ACTION),
      card: buildActionCardSpec(CREATE_EXTERNAL_ACTION, { names, requesterAgentId: AGENT_ID }) as never,
    },
  };
}

/** A request card asking Ava to stop Juno, as the server stores it (RFC 085 §4.2). */
function requestAction(extra: Partial<PreparedRequestAction> = {}): PreparedRequestAction {
  return {
    type: "request:prepare", operation: "agent:stop", route: "POST /api/agents/:id/stop", params: { id: JUNO_ID }, body: {},
    permission: "controlAgentRuntime", addressee: { kind: "user", userId: VIEWER_ID, handle: "ava" },
    note: "Juno has been looping on the same deploy for an hour.", template: "agent.stop", summaryModel: { agent: { kind: "agent", id: JUNO_ID } },
    display: { title: "actionCard.preparedRequest.agentStop.title", verb: "actionCard.preparedRequest.agentStop.verb", fields: [{ label: "actionCard.field.agent", value: "agent" }] },
    digest: "08cc157dae0e49cd813d13b47f057c938ff4597e274f0e9bd0a9986529d2aba1", attempt: 1, ...extra,
  };
}

/** The request card as a person's client is served it, with its form, in `state` (and its result once it ended). */
function requestMetadata(action: PreparedRequestAction, state: ActionCardMetadata["state"], result?: ActionCardResult): ActionCardMetadata {
  const names = { agents: { [AGENT_ID]: "Scout", [JUNO_ID]: "Juno" }, users: { [VIEWER_ID]: "ava", [HUMAN_ID]: "wendy" } };
  const card = withActionCardForms(buildActionCardSpec(action, { requesterAgentId: AGENT_ID, names, ...(result ? { result } : {}) }), buildPreparedRequestForms(action));
  return {
    kind: "action-card", state, sourceServerId: SERVER_ID, confirmationVersion: 1, requesterAgentId: AGENT_ID, action,
    presentation: { ...buildActionCardPresentation(action), card: card as never }, ...(result ? { result } : {}),
  };
}

const REQUEST_DECLINED = requestMetadata(requestAction(), "expired", {
  kind: "prepared-request", outcome: "declined", status: null, attempt: 1, decidedByUserId: VIEWER_ID, decidedAt: "2026-11-30T03:35:00.000Z",
});
const REQUEST_REFUSED = requestMetadata(requestAction({
  attempt: 2, refusal: { status: 403, code: "insufficient_role", message: "Only this agent's creator or a server owner or admin can stop it.", attempt: 1, at: "2026-11-30T03:33:58.609Z" },
}), "prepared");
/** The same request for Wendy, read by Ava. */
const REQUEST_WAITING = requestMetadata(requestAction({ addressee: { kind: "user", userId: HUMAN_ID, handle: "wendy" } }), "prepared");

/** A description at its limit (QUESTION_ASK_LIMITS.description, 300 characters). */
const LONG_DESCRIPTION = {
  en: "Tue has on-call cover from the platform team until 18:00, and the database migration in this release needs forty minutes of read-only time. Wed is calmer but nobody from billing is around until noon, so a rollback of the invoice job would wait. Thu works for both teams, but it's the eve of a freeze.",
  zh: "周二平台组有人值班到下午六点，这次发布里的数据库迁移需要大约四十分钟的只读时间，期间用户不能修改设置，但可以正常收发消息。周三人少一些，不过账单组的同事中午以前都不在，如果发票任务需要回滚，就得等到下午。周四两边的人都在，但那天是冻结前的最后一天，出了问题没有缓冲时间。另外，上次在周一发布时监控告警延迟了半小时，这个问题已经修好，但还没有在真实发布中验证过。如果选周五，就要等到下周冻结结束以后，也就是推迟整整一周，客户那边答应的时间会来不及。请选一个你觉得风险最小的时间，我会按你的选择去准备发布清单和回滚方案，并提前通知相关的同事和客户，确认他们那边也没有问题以后再开始正式的发布操作，谢谢你。",
};
const LONG_OPTIONS = {
  en: [{ value: "tue", label: "Tue 10:00" }, { value: "wed", label: "Wed 15:00" }, { value: "thu", label: "Thu 10:00" }, { value: "next_week", label: "After the freeze" }],
  zh: [{ value: "tue", label: "周二 10:00" }, { value: "wed", label: "周三 15:00" }, { value: "thu", label: "周四 10:00" }, { value: "next_week", label: "冻结结束以后" }],
};

/** `questionAction` with a description at its limit and four options. */
function longQuestionAction(zh: boolean): QuestionAskAction {
  const action = questionAction("viewer", zh);
  const lang = zh ? "zh" : "en";
  return { ...action, questions: action.questions.map((question) => ({ ...question, description: LONG_DESCRIPTION[lang], options: LONG_OPTIONS[lang] })) };
}

/** Three questions, each with a description (the first at its limit), one of them written: the sheet. */
function describedQuestionsAction(asked: "viewer" | "wendy"): QuestionAskAction {
  const action = questionAction(asked, false);
  return {
    ...action,
    questions: [
      { ...action.questions[0]!, description: LONG_DESCRIPTION.en, options: LONG_OPTIONS.en },
      {
        id: "envs", kind: "multiple", required: true, text: "Which environments go first?", description: "Canary takes 5% of traffic for an hour before the rest.",
        options: [{ value: "staging", label: "Staging" }, { value: "canary", label: "Canary" }, { value: "prod", label: "All of prod" }],
      },
      { id: "notes", kind: "text", required: false, text: "Anything I should watch for?", description: "Seen only by you, me and the on-call engineer." },
    ],
  } as QuestionAskAction;
}

/** Three questions (the sheet), the first with options too long for one line (#triage:#812). */
function longOptionsQuestionsAction(): QuestionAskAction {
  const action = questionAction("viewer", true);
  return {
    ...action,
    questions: [
      {
        id: "style", kind: "single", required: true, text: "右侧文章列表里喜欢哪种视觉风格？",
        options: [
          { value: "minimal", label: "极简克制：未读小圆点 / 在读迷你进度圈+% / 已读打勾，列表其余部分保持干净，不加任何额外的标签和颜色" },
          { value: "plain", label: "直白文字：明确写“未读 / 读到 45% / 已读”" },
        ],
      },
      action.questions[0]!,
      { id: "notes", kind: "text", required: false, text: "还有别的想法吗？" },
    ],
  } as QuestionAskAction;
}

/** One written question (the sheet), its description at its limit. */
function describedQuestionAction(): QuestionAskAction {
  const action = questionAction("viewer", false);
  return { ...action, questions: [{ id: "approve", kind: "text", required: true, text: "Can I start the release?", description: LONG_DESCRIPTION.en }] } as QuestionAskAction;
}

/** A week from when the page opened: the card says "7 days left". */
const IN_A_WEEK = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

/** A one-question card an agent asks `asked` (the viewer, or Wendy); `zh`: the agent wrote it in Chinese. */
function questionAction(asked: "viewer" | "wendy", zh: boolean): QuestionAskAction {
  return {
    type: "question:ask",
    addressee: asked === "viewer" ? { kind: "user", userId: VIEWER_ID, handle: "ava" } : { kind: "user", userId: HUMAN_ID, handle: "wendy" },
    reason: zh ? "排期前想先确认一下。" : "Before I schedule the release.",
    expiresInMinutes: 4320,
    expiresAt: IN_A_WEEK,
    questions: [{
      id: "window", kind: "single", required: true, text: zh ? "哪个发布时间合适？" : "Which deploy window works for you?",
      options: [{ value: "tue", label: zh ? "周二 10:00" : "Tue 10:00" }, { value: "wed", label: zh ? "周三 15:00" : "Wed 15:00" }],
    }],
  };
}

/** Asked of Ava: which plan to buy (one question), or that and two more. */
function answeredQuestionAction(zh: boolean, many: boolean): QuestionAskAction {
  const plan = {
    id: "plan", kind: "single", required: true, text: zh ? "买哪档 Google AI Ultra？" : "Which Google AI Ultra plan should I buy?",
    options: [
      { value: "pro", label: zh ? "SGD 289.98/月（20x Pro 用量，30TB）" : "SGD 289.98/mo (20x Pro usage, 30 TB)" },
      { value: "basic", label: zh ? "SGD 32.98/月（基础版）" : "SGD 32.98/mo (Basic)" },
    ],
  } as const;
  const when = {
    id: "when", kind: "single", required: true, text: zh ? "什么时候买？" : "When should I buy it?",
    options: [{ value: "now", label: zh ? "现在" : "Now" }, { value: "later", label: zh ? "下个月" : "Next month" }],
  } as const;
  const note = { id: "note", kind: "text", required: false, text: zh ? "还有什么要注意的？" : "Anything else I should know?" } as const;
  return {
    ...questionAction("viewer", zh),
    reason: zh ? "订阅前想先确认一下。" : "Before I subscribe.",
    questions: many ? [plan, when, note] : [plan],
  } as QuestionAskAction;
}

/** Ava answered it at 09:44: the first option; on the three-question card her own words for the second and a written note. */
function answeredQuestionMetadata(zh: boolean, many: boolean): ActionCardMetadata {
  const action = answeredQuestionAction(zh, many);
  const answers = many
    ? {
      plan: { kind: "choice", selected: ["pro"] },
      when: { kind: "choice", selected: [], other: zh ? "先买便宜那档，下个月再看" : "Start with the cheaper one, decide next month" },
      note: { kind: "text", text: zh ? "记得用公司卡。" : "Use the company card." },
    }
    : { plan: { kind: "choice", selected: ["pro"] } };
  const result = { kind: "question-answers", ref: null, answeredBy: { userId: VIEWER_ID, handle: "ava" }, answeredAt: "2026-11-23T09:44:00.000Z", answers } as const;
  return questionMetadata("viewer", zh, {
    state: "executed", executedAt: "2026-11-23T09:44:00.000Z", executedByUserId: VIEWER_ID, executedByUserName: "Ava", result,
  } as Partial<ActionCardMetadata>, action);
}

/** The described three-question card, answered by Ava at 09:44: Thu 10:00, two environments, a note. */
function answeredDescribedMetadata(): ActionCardMetadata {
  const answers = {
    window: { kind: "choice", selected: ["thu"] },
    envs: { kind: "choice", selected: ["staging", "canary"] },
    notes: { kind: "text", text: "Watch the invoice job after the migration." },
  };
  const result = { kind: "question-answers", ref: null, answeredBy: { userId: VIEWER_ID, handle: "ava" }, answeredAt: "2026-11-23T09:44:00.000Z", answers } as const;
  return questionMetadata("viewer", false, {
    state: "executed", executedAt: "2026-11-23T09:44:00.000Z", executedByUserId: VIEWER_ID, executedByUserName: "Ava", result,
  } as Partial<ActionCardMetadata>, describedQuestionsAction("viewer"));
}

/** The question card as a person's client is served it, in the state `served` says. */
function questionMetadata(asked: "viewer" | "wendy", zh: boolean, served: Partial<ActionCardMetadata>, action = questionAction(asked, zh)): ActionCardMetadata {
  const names = { agents: { [AGENT_ID]: "Scout" }, users: { [VIEWER_ID]: "ava", [HUMAN_ID]: "wendy" } };
  const result = served.result ?? null;
  return {
    kind: "action-card",
    state: "prepared",
    sourceServerId: SERVER_ID,
    confirmationVersion: 1,
    requesterAgentId: AGENT_ID,
    action,
    presentation: { ...buildActionCardPresentation(action), card: buildQuestionAskCard(action, { requesterAgentId: AGENT_ID, names, result }) as never },
    ...served,
  };
}

/** An open card on a server that offers closing: served with its deadline and `answererCanClose`. */
const QUESTION_OPEN = { expiresAt: IN_A_WEEK, answererCanClose: true } satisfies Partial<ActionCardMetadata>;
/** Closed by Wendy, as a person's client is served it: `expired`, with when and who. */
const QUESTION_CLOSED = {
  state: "expired", closedAt: "2026-11-23T09:44:00.000Z", closedBy: { userId: HUMAN_ID, handle: "wendy" },
} satisfies Partial<ActionCardMetadata>;
const QUESTION_WITHDRAWN = { state: "withdrawn", withdrawnAt: "2026-11-23T09:44:00.000Z" } satisfies Partial<ActionCardMetadata>;
/** Past its time an hour ago, still `prepared` (soft expiry, #triage:#763): served with its deadline and `answererCanClose`. */
const AN_HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const QUESTION_PAST_DEADLINE = { expiresAt: AN_HOUR_AGO, answererCanClose: true } satisfies Partial<ActionCardMetadata>;
const pastDeadlineAction = (zh: boolean): QuestionAskAction => ({ ...questionAction("viewer", zh), expiresInMinutes: 1440, expiresAt: AN_HOUR_AGO });

/** An agent:create card with the server's Close (withPlainCardClose), served as `served` says. */
function plainWithClose(served: Partial<ActionCardMetadata> = {}): ActionCardMetadata {
  const presentation = { ...buildActionCardPresentation(AGENT_CREATE_ACTION), card: withPlainCardClose(buildActionCardSpec(AGENT_CREATE_ACTION)) as never };
  return { ...metadata(AGENT_CREATE_ACTION, "prepared"), presentation, ...served };
}
const MARTIN_ID = "9c3d4e5f-6071-4829-8304-a5b6c7d8e9f0";
const PLAIN_CLOSED_BY_MARTIN = { state: "expired", closedAt: "2026-12-12T09:44:00.000Z", closedBy: { userId: MARTIN_ID, handle: "martin" } } satisfies Partial<ActionCardMetadata>;
const METADATA: Record<(typeof ACTION_CARD_CASE_IDS)[number], ActionCardMetadata> = {
  [PLAIN_CLOSE_OPEN_CASE]: plainWithClose(),
  [PLAIN_CLOSE_UNDO_CASE]: plainWithClose(),
  [PLAIN_CLOSED_CASE]: plainWithClose(PLAIN_CLOSED_BY_MARTIN),
  [PLAIN_CLOSED_PHONE_CASE]: plainWithClose(PLAIN_CLOSED_BY_MARTIN),
  ...Object.fromEntries(MCP_REQUEST_CASES.map((caseId) => [caseId, mcpRequestMetadata(mcpRequestState(caseId)!)])) as Record<(typeof MCP_REQUEST_CASES)[number], ActionCardMetadata>,
  [QUESTION_OPEN_CASE]: questionMetadata("viewer", false, QUESTION_OPEN),
  [QUESTION_OPEN_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN),
  [QUESTION_UNDO_CASE]: questionMetadata("viewer", false, QUESTION_OPEN),
  [QUESTION_UNDO_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN),
  [QUESTION_CLOSED_CASE]: questionMetadata("wendy", false, QUESTION_CLOSED),
  [QUESTION_CLOSED_ZH_CASE]: questionMetadata("wendy", true, QUESTION_CLOSED),
  [QUESTION_NOT_CLOSABLE_CASE]: questionMetadata("wendy", false, QUESTION_OPEN),
  [QUESTION_NOT_CLOSABLE_ZH_CASE]: questionMetadata("wendy", true, QUESTION_OPEN),
  [QUESTION_WITHDRAWN_CASE]: questionMetadata("viewer", false, QUESTION_WITHDRAWN),
  [QUESTION_WITHDRAWN_ZH_CASE]: questionMetadata("viewer", true, QUESTION_WITHDRAWN),
  [QUESTION_PAST_DEADLINE_CASE]: questionMetadata("viewer", false, QUESTION_PAST_DEADLINE, pastDeadlineAction(false)),
  [QUESTION_PAST_DEADLINE_ZH_CASE]: questionMetadata("viewer", true, QUESTION_PAST_DEADLINE, pastDeadlineAction(true)),
  [QUESTION_LONG_CASE]: questionMetadata("viewer", false, QUESTION_OPEN, longQuestionAction(false)),
  [QUESTION_LONG_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN, longQuestionAction(true)),
  [QUESTION_LONG_PHONE_CASE]: questionMetadata("viewer", false, QUESTION_OPEN, longQuestionAction(false)),
  [QUESTION_DESCRIPTION_SHEET_CASE]: questionMetadata("viewer", false, QUESTION_OPEN, describedQuestionsAction("viewer")),
  [QUESTION_DESCRIPTION_SHEET_PHONE_CASE]: questionMetadata("wendy", false, QUESTION_OPEN, describedQuestionsAction("wendy")),
  [QUESTION_LONG_OPTIONS_SHEET_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN, longOptionsQuestionsAction()),
  [QUESTION_LONG_OPTIONS_SHEET_PHONE_ZH_CASE]: questionMetadata("viewer", true, QUESTION_OPEN, longOptionsQuestionsAction()),
  [QUESTION_DESCRIPTION_ONE_PHONE_CASE]: questionMetadata("viewer", false, QUESTION_OPEN, describedQuestionAction()),
  [QUESTION_ANSWERED_DESCRIPTION_PHONE_CASE]: answeredDescribedMetadata(),
  [QUESTION_ANSWERED_CASE]: answeredQuestionMetadata(false, false),
  [QUESTION_ANSWERED_ZH_CASE]: answeredQuestionMetadata(true, false),
  [QUESTION_ANSWERED_MANY_CASE]: answeredQuestionMetadata(false, true),
  [QUESTION_ANSWERED_MANY_ZH_CASE]: answeredQuestionMetadata(true, true),
  [EXPIRED_CASE]: { ...metadata(EXPIRED_ACTION, "expired"), expiresAt: "2026-10-06T09:41:00.000Z" },
  [REQUEST_DECLINED_CASE]: REQUEST_DECLINED,
  [REQUEST_REFUSED_CASE]: REQUEST_REFUSED,
  [REQUEST_WAITING_CASE]: REQUEST_WAITING,
  [REQUEST_WAITING_PHONE_CASE]: REQUEST_WAITING,
  [QUESTION_WAITING_PHONE_CASE]: questionMetadata("wendy", false, QUESTION_OPEN),
  [QUESTION_WAITING_PHONE_ZH_CASE]: questionMetadata("wendy", true, QUESTION_OPEN),
  [MCP_REQUEST_WAITING_PHONE_CASE]: mcpRequestMetadata("waiting"),
  [MCP_CONNECT_CASE]: metadata(MCP_CONNECT_ACTION, "prepared", { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" } }),
  [MCP_ACCOUNTS_CASE]: metadata(MCP_CONNECT_ACTION, "prepared", { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" } }),
  [MCP_ASK_ADMIN_CASE]: metadata(MCP_CONNECT_ACTION, "prepared", { mcpApp: "Notion", agents: { [AGENT_ID]: "Scout" } }),
  [AGENT_CREATE_CASE]: metadata(AGENT_CREATE_ACTION, "prepared"),
  [CREATE_EXTERNAL_CASE]: createExternalMetadata(),
  [CREATE_EXTERNAL_PHONE_CASE]: createExternalMetadata(),
  [PLAN_UPGRADE_GENERAL_CASE]: metadata(PLAN_UPGRADE_GENERAL_ACTION, "prepared"),
  [AGENT_MIGRATE_CASE]: metadata(AGENT_MIGRATE_ACTION, "prepared", { agents: { [AGENT_ID]: "Scout" } }),
  [AGENT_MIGRATE_BATCH_CASE]: metadata(AGENT_MIGRATE_BATCH_ACTION, "prepared", BATCH_NAMES),
  [AGENT_MIGRATE_BATCH_RUNNING_CASE]: metadata(AGENT_MIGRATE_BATCH_ACTION, "executed", BATCH_NAMES, BATCH_RUNNING),
  [AGENT_MIGRATE_BATCH_DIALOG_CASE]: metadata(AGENT_MIGRATE_BATCH_ACTION, "prepared", BATCH_NAMES),
  [AGENT_MIGRATE_BATCH_DIALOG_RUNNING_CASE]: metadata(AGENT_MIGRATE_BATCH_ACTION, "executed", BATCH_NAMES, BATCH_RUNNING),
  [AGENT_MIGRATE_BATCH_DIALOG_PHONE_CASE]: metadata(AGENT_MIGRATE_BATCH_ACTION, "prepared", BATCH_NAMES),
};

/** What the connect card's picker reads for a viewer who manages the server. */
const MCP_AUTHORIZATION = {
  mcpServerId: APP_ID,
  agentId: AGENT_ID,
  viewerRole: "server_manager",
  app: { name: "Notion", authKind: "oauth" },
  candidates: [
    { connectionId: "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293", name: "Team Notion", isServerDefault: true, status: "ready" },
    { connectionId: "6b7c8d9e-0f1a-4b2c-9d4e-5f6071829304", name: "Ava's Notion", isServerDefault: false, status: "ready" },
  ],
  binding: { present: false, visibleToViewer: false, connectionId: null },
  canAuthorizeNew: true,
  canSetServerDefault: true,
  newConnectionPinnable: true,
  pendingGrant: null,
} as McpConnectionAuthorizationView;

/** RFC 087 on, a server manager: their own account, the shared one for all agents (used by Juno too), new sign-ins. */
const MCP_ACCOUNTS_AUTHORIZATION = {
  ...MCP_AUTHORIZATION,
  options: {
    personal: {
      connections: [{ connectionId: "7c8d9e0f-1a2b-4c3d-8e5f-607182930416", name: "Notion", label: "ava@acme.com", status: "ready", agentIds: [] }],
      canConnectPersonal: true,
    },
    shared: {
      connections: [{ connectionId: "5a6b7c8d-9e0f-4a1b-8c3d-4e5f60718293", name: "Team Notion", label: "team@acme.com", status: "ready", agentIds: [JUNO_ID], allAgents: true }],
      canConnectShared: true,
    },
  },
  account: null,
} as McpConnectionAuthorizationView;

/** RFC 087 on, a member with nothing to give: Ask an admin. */
const MCP_ASK_ADMIN_AUTHORIZATION = {
  ...MCP_AUTHORIZATION,
  viewerRole: "observer",
  candidates: [],
  canAuthorizeNew: false,
  canSetServerDefault: false,
  newConnectionPinnable: false,
  options: { personal: { connections: [], canConnectPersonal: false } },
  account: null,
} as McpConnectionAuthorizationView;

const MCP_AUTHORIZATION_BY_CASE: Partial<Record<(typeof ACTION_CARD_CASE_IDS)[number], McpConnectionAuthorizationView>> = {
  [MCP_ACCOUNTS_CASE]: MCP_ACCOUNTS_AUTHORIZATION,
  [MCP_ASK_ADMIN_CASE]: MCP_ASK_ADMIN_AUTHORIZATION,
};

function primeStores(metadata: ActionCardMetadata, authorization: McpConnectionAuthorizationView, request: McpRequestState | null, plan: "free" | "pro" = "pro") {
  useAuthStore.setState({ user: { id: VIEWER_ID, name: "ava", displayName: "Ava" } } as never);
  useServerStore.setState({
    current: { id: SERVER_ID, slug: "acme", name: "Acme", role: "owner", plan },
    members: [{ userId: MARTIN_ID, name: "martin", displayName: "Martin" }, { userId: HUMAN_ID, name: "wendy", displayName: "Wendy" }, { userId: VIEWER_ID, name: "ava", displayName: "Ava" }],
  } as never);
  useAgentStore.setState({ agents: [{ id: AGENT_ID, name: "scout", displayName: "Scout" }, { id: JUNO_ID, name: "juno", displayName: "Juno" }] } as never);
  // The viewer (an owner) lists the server's computers: a card names a computer only from this list.
  useMachineStore.setState({ machines: [
    { id: COMPUTER_ID, name: "Mac mini", status: "online", isComputer: true },
    { id: OLD_COMPUTER_ID, name: "hetzner-old", status: "online", isComputer: true },
  ] } as never);
  useChannelStore.setState({
    channels: [{ id: CHANNEL_ID, serverId: SERVER_ID, name: "general", type: "channel", joined: true, archivedAt: null }],
    dmChannels: [],
  } as never);
  useMessageStore.setState({
    currentChannelId: CHANNEL_ID,
    channelMessages: { [CHANNEL_ID]: [{ id: MESSAGE_ID, channelId: CHANNEL_ID, actionMetadata: metadata }] },
    messages: [{ id: MESSAGE_ID, channelId: CHANNEL_ID, actionMetadata: metadata }],
  } as never);
  api.get = (async (url: string) => {
    if (url === `/mcp/servers/${APP_ID}/connection-authorization`) return { data: authorization };
    if (url === `/agent-migration-batches/${BATCH_ID}`) return { data: batchView(metadata.state === "executed") };
    if (request && url === `/mcp/account-requests/${MESSAGE_ID}`) {
      return { data: { ...MCP_REQUEST_SUBJECT, expiresAt: "2999-01-01T00:00:00.000Z", myAnswer: null, account: null, stopAsking: false, ...MCP_REQUEST[request].view } };
    }
    throw new Error(`visual case: unexpected GET ${url}`);
  }) as typeof api.get;
  // A question card's close never answers here (a capture shows the card before it ends); nothing else is posted.
  // Use my account answers the case's own outcome; a sign-in never starts here.
  if (request) {
    api.post = (async (url: string) => {
      if (url === `/mcp/account-requests/${MESSAGE_ID}/use` && MCP_REQUEST[request].use) return { data: MCP_REQUEST[request].use };
      return new Promise(() => {});
    }) as typeof api.post;
  }
  if (metadata.action.type === "question:ask" || metadata.action.type === "agent:create") {
    api.post = (async (url: string) => {
      if (url === `/actions/${MESSAGE_ID}/close`) return new Promise(() => {});
      throw new Error(`visual case: unexpected POST ${url}`);
    }) as typeof api.post;
  }
}

/**
 * Presses the card's × and holds its Undo wait, so "Closed · Undo" stays for
 * the capture: the wait's own timer (questionSubmitUndo.ts, the only one of
 * QUESTION_SUBMIT_UNDO_MS) is never started. Undo takes focus as it appears;
 * the case drops it, as after a press with a pointer no focus ring shows.
 * Pressed a tick after mount (StrictMode mounts effects twice; the first
 * press is cancelled).
 */
function holdCloseUndo(): () => void {
  const startTimer = window.setTimeout.bind(window);
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
    (delay === QUESTION_SUBMIT_UNDO_MS ? 0 : startTimer(handler, delay, ...args))) as typeof window.setTimeout;
  const press = startTimer(() => {
    document.querySelector<HTMLButtonElement>("[data-action-card-close]")?.click();
    startTimer(() => (document.activeElement as HTMLElement | null)?.blur(), 50);
  }, 0);
  return () => window.clearTimeout(press);
}

export function ActionCardCase({ caseId }: { caseId: (typeof ACTION_CARD_CASE_IDS)[number] }) {
  const cardMetadata = METADATA[caseId];
  const [ready] = useState(() => {
    // An upgrade card is open only on a Free server (on Pro it reads "Upgraded to Pro").
    primeStores(cardMetadata, MCP_AUTHORIZATION_BY_CASE[caseId] ?? MCP_AUTHORIZATION, mcpRequestState(caseId), caseId === PLAN_UPGRADE_GENERAL_CASE ? "free" : "pro");
    return true;
  });
  const holdsUndo = HELD_UNDO_CASES.includes(caseId);
  useEffect(() => (holdsUndo ? holdCloseUndo() : undefined), [holdsUndo]);
  if (!ready) return null;
  return (
    <main className="min-h-screen bg-layer-canvas p-0 font-display text-foreground">
      {/* 640 wide, or the window's width under that (a phone capture). */}
      <div data-visual-case={caseId} className="flex flex-col gap-4 p-4" style={{ width: 640, maxWidth: "100%" }}>
        <div className="flex min-w-0 gap-3">
          <div className="size-9 shrink-0 rounded-full bg-fill-muted" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2 text-sm"><span className="font-semibold">Scout</span><span className="text-xs text-foreground-hint">09:41</span></div>
            <ActionCard messageId={MESSAGE_ID} metadata={cardMetadata} channelId={CHANNEL_ID} />
          </div>
        </div>
      </div>
    </main>
  );
}
