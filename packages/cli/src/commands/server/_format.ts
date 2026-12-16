import { sampleAgentInfo, sampleChannel, sampleHumanInfo } from "../_axExampleFixtures";
import { axSurface } from "../../core/renderer";
import type {
  AgentAgentInfo,
  AgentChannelInfo,
  AgentChannelMembersData,
  AgentComputerInfo,
  AgentHumanInfo,
  AgentPageInfo,
  AgentServerData,
} from "@botiverse/raft-shared";
import type { AgentApiCreateChoicesResponse, AgentCreateChoiceModelListRead, AgentCreateChoiceModelRead } from "@botiverse/raft-shared";
import {
  AGENT_ROW_UNPRINTABLE,
  formatAgentRowTexts,
  formatAgentChannelInfo,
  formatAgentChannelMembers,
  formatAgentServerAgents,
  formatAgentServerChannels,
  formatAgentServerComputers,
  formatAgentServerHumans,
  formatAgentServerInfo,
  formatAgentServerSummary,
  formatAgentUserInfo,
} from "@botiverse/raft-shared/src/agentCliSurface";

// Canonical server info formatting for agent-facing output. The text lives in
// `@botiverse/raft-shared` (`agentText/server.ts`) so the SDK renders the same
// bytes; this file keeps the axSurface registrations and their examples.
// An AX contract, not an implementation detail. Pinned by `_format.test.ts`.

type ChannelInfo = AgentChannelInfo;
type AgentInfo = AgentAgentInfo;
type HumanInfo = AgentHumanInfo;
type ChannelMembersData = AgentChannelMembersData;
type ServerData = AgentServerData;
type PageInfo = AgentPageInfo;

const sampleComputers: AgentComputerInfo[] = [
  { name: "mac-mini", description: "Browser QA only; no deploys from here.", online: true, agents: ["Alice", "Scout"] },
  { name: "build-box", description: null, online: false, agents: [] },
];
const sampleAgentOnComputer: AgentInfo = { ...sampleAgentInfo, computer: { name: "mac-mini", description: "Browser QA only; no deploys from here.", online: true } };

export const formatServerInfo = axSurface(
  "Server overview: runtime context, channels, agents, humans.",
  (data: ServerData, now?: number): string => formatAgentServerInfo(data, "cli", now),
  {
    examples: [{ args: [{ serverRole: "member", runtimeContext: { agentId: "00000000-0000-0000-0000-000000000001", runtime: "claude", model: "claude-fable-5", daemonVersion: "1.0.23" }, channels: [sampleChannel, { id: "c-2", name: "private-x", joined: false, type: "private", description: null }], agents: [sampleAgentInfo], humans: [sampleHumanInfo] }] }],
  },
);

export const formatChannelInfo = axSurface(
  "Single channel detail block.",
  (channel: ChannelInfo, memberCounts?: { agents?: number; humans?: number } | null): string => formatAgentChannelInfo(channel, memberCounts),
  {
    examples: [{ args: [sampleChannel, { agents: 2, humans: 3 }] }],
  },
);

export const formatServerSummary = axSurface(
  "Compact server summary.",
  (data: ServerData): string => formatAgentServerSummary(data),
  {
    examples: [
      { args: [{ serverRole: "member", channels: [sampleChannel], agents: [sampleAgentInfo], humans: [sampleHumanInfo] }] },
      { args: [{ serverRole: "member", channels: [sampleChannel], agents: [sampleAgentOnComputer], humans: [sampleHumanInfo], computers: sampleComputers }] },
    ],
  },
);

export const formatServerChannels = axSurface(
  "Channel listing page.",
  (channels: ChannelInfo[], page?: PageInfo, now?: number, archivedNotShown?: { count: number; listCommand: string }): string =>
    formatAgentServerChannels(channels, page, now, archivedNotShown),
  {
    examples: [
      {
        args: [[sampleChannel], { total: 1, offset: 0, limit: 50 }, undefined, { count: 2, listCommand: "raft server info --channels --archived" }],
      },
      { args: [[sampleChannel, { id: "c-3", name: "old-things", joined: true, type: "channel", archived: true, muted: true }]] },
      {
        args: [[
          { ...sampleChannel, lastPostAt: "2026-10-18T07:12:40.000Z" },
          { id: "c-4", name: "empty-room", joined: false, type: "channel", lastPostAt: null },
        ], undefined, Date.parse("2026-10-21T08:30:00.000Z")],
      },
    ],
  },
);

export const formatServerAgents = axSurface(
  "Agent listing page.",
  (agents: AgentInfo[], page?: PageInfo): string => formatAgentServerAgents(agents, page),
  {
    examples: [{ args: [[sampleAgentInfo]] }, { args: [[sampleAgentOnComputer, { name: "Scout", status: "idle", role: "admin", description: null, computer: null }]] }],
  },
);

export const formatServerComputers = axSurface(
  "Computer listing page: each Computer's description, whether it is online, and its agents; one line when the caller can't see Computers.",
  (computers: AgentComputerInfo[] | null, page?: PageInfo): string => formatAgentServerComputers(computers, page),
  {
    examples: [
      { args: [sampleComputers, { total: 2, offset: 0, limit: 50 }] },
      { args: [null] },
    ],
  },
);

export const formatServerHumans = axSurface(
  "Human listing page.",
  (humans: HumanInfo[], page?: PageInfo): string => formatAgentServerHumans(humans, page),
  {
    examples: [{ args: [[sampleHumanInfo, { name: "bob", role: null, description: null }]] }],
  },
);

export const formatUserInfo = axSurface(
  "Narrow visible facts for one user/agent.",
  (user: { kind: "agent"; value: AgentInfo } | { kind: "human"; value: HumanInfo }, memberships: ChannelInfo[], page?: PageInfo, skippedChannels: number = 0): string => formatAgentUserInfo(user, memberships, page, skippedChannels),
  {
    examples: [
      { args: [{ kind: "agent", value: sampleAgentInfo }, [sampleChannel], undefined, 1] },
      { args: [{ kind: "agent", value: sampleAgentOnComputer }, [sampleChannel]] },
    ],
  },
);

export const formatChannelMembers = axSurface(
  "Channel membership with server-role labels.",
  (data: ChannelMembersData): string => formatAgentChannelMembers(data),
  {
    examples: [{ args: [{ channel: sampleChannel, agents: [{ name: "Alice", status: "online" }], humans: [sampleHumanInfo, { name: "bob" }] }] }],
  },
);

// `raft server runtimes` (runtimes.ts, #triage:#821).
//
// Every line is Raft's own: a value on it is of a closed shape (a runtime or
// model id, an effort, a time as the Server writes one) or `?`. A Computer's
// name and description are someone's free text and stand on lines of their
// own behind the gutter. Model labels (a Computer's own text) are not printed:
// `--json` carries them.

const CHOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const CHOICE_EFFORT_RE = /^[a-z][a-z0-9_-]{0,23}$/;
// A reason code; anything else is shown as `?`, never as free text.
const CHOICE_REASON_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
// Why a Computer's model list could not be read, in words, for the codes whose
// meaning the runtime form contract fixes (RUNTIME_FORM_V2_OPTION_SOURCE_REASONS).
// Any other code is shown as sent; `--json` always carries the code.
const CHOICE_MODELS_UNREAD_WORDS: Readonly<Record<string, string>> = {
  machine_offline: "the Computer is offline",
  not_signed_in: "the runtime is not signed in there",
  runtime_outdated: "the runtime there is too old to list its models",
  probe_timeout: "the Computer did not answer in time",
  no_models: "the runtime listed no models",
};
const CHOICE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const CHOICE_DISPLAY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .+-]{0,59}$/;

const choiceId = (value: unknown): string => (typeof value === "string" && CHOICE_ID_RE.test(value) ? value : AGENT_ROW_UNPRINTABLE);

function choiceModelLine(model: AgentCreateChoiceModelRead, indent: string): string {
  const efforts = (model.efforts ?? []).filter((effort) => CHOICE_EFFORT_RE.test(effort));
  const defaultEffort = model.defaultEffort && CHOICE_EFFORT_RE.test(model.defaultEffort) ? model.defaultEffort : null;
  const effortText = efforts.length > 0
    ? `  efforts: ${efforts.join(", ")}${defaultEffort ? ` (default ${defaultEffort})` : ""}`
    : "";
  return `${indent}${choiceId(model.id)}${effortText}`;
}

function choiceModelListLines(list: AgentCreateChoiceModelListRead, indent: string): string[] {
  const fetchedAt = list.fetchedAt && CHOICE_TIME_RE.test(list.fetchedAt) ? list.fetchedAt : null;
  const reason = list.reason ? (CHOICE_REASON_RE.test(list.reason) ? list.reason : "?") : null;
  const state = list.state === "live"
    ? "asked now"
    : list.state === "cached"
      ? `the Computer's last answer${fetchedAt ? `, ${fetchedAt}` : ""}`
      : list.state === "not_cached"
        ? "not asked recently; the bundled list only"
        : list.state === "unavailable"
          ? `could not be read${reason ? (Object.hasOwn(CHOICE_MODELS_UNREAD_WORDS, reason) ? `: ${CHOICE_MODELS_UNREAD_WORDS[reason]}` : ` (${reason})`) : ""}`
          // A state a newer Server added: shown as sent (when it is a code), never a failure.
          : `${CHOICE_REASON_RE.test(String(list.state)) ? String(list.state) : "?"}${reason ? ` (${reason})` : ""}`;
  const models = list.groups.reduce((count, group) => count + group.models.length, 0);
  const lines = [`${indent}models (${state})${models === 0 ? ": none" : ":"}`];
  for (const group of list.groups) {
    if (group.models.length === 0) continue;
    const inner = group.when ? `${indent}    ` : `${indent}  `;
    if (group.when) lines.push(`${indent}  when ${choiceId(group.when.field)} is ${choiceId(group.when.value)}${group.defaultModel ? ` (default ${choiceId(group.defaultModel)})` : ""}:`);
    else if (group.defaultModel) lines.push(`${indent}  default: ${choiceId(group.defaultModel)}`);
    lines.push(...group.models.map((model) => choiceModelLine(model, inner)));
  }
  return lines;
}

export const CREATE_CHOICES_HEAD = [
  "## Create Agent choices",
  "",
  "What the Create Agent dialog would offer now, read-only, by your role on this server. On an agent:create card you only suggest; the person confirming picks in the dialog, which applies a suggestion only if it offers it then.",
];

export const formatCreateChoices = axSurface(
  "Reply of `raft server runtimes`: the runtimes this server offers for new agents with their compiled model lists; for an admin agent also each Computer (name and description quoted under it) with its runtimes, models and efforts, and the hosted models.",
  (data: AgentApiCreateChoicesResponse): string => {
    const lines = [...CREATE_CHOICES_HEAD, "", "Runtimes this server offers for new agents (its switches, server-wide):"];
    if (data.runtimes.length === 0) lines.push("(none)");
    for (const runtime of data.runtimes) {
      const name = CHOICE_DISPLAY_NAME_RE.test(runtime.displayName) ? ` (${runtime.displayName})` : "";
      lines.push(`- ${choiceId(runtime.id)}${name}${runtime.staticModels === null ? ": models depend on the Computer" : ""}`);
      if (runtime.staticModels) lines.push(...runtime.staticModels.map((model) => choiceModelLine(model, "    ")));
    }
    lines.push("");
    if (data.computers === null) {
      lines.push("Computers: not shown to your role on this server. Leave the Computer out of the card, or ask a person which one to use.");
    } else {
      lines.push("Computers (models are each Computer's last answer; name one Computer and one runtime to ask it now):");
      if (data.computers.length === 0) lines.push("(none)");
      for (const computer of data.computers) {
        lines.push(`Computer (${computer.online ? "online" : "offline"})`);
        lines.push(...formatAgentRowTexts([
          { label: "name", text: computer.name },
          ...(computer.description ? [{ label: "description", text: computer.description }] : []),
        ]));
        if (computer.runtimes.length === 0) lines.push("  runtimes: none offered here");
        for (const runtime of computer.runtimes) {
          const status = runtime.selectable
            ? "offered"
            : runtime.reason === "not_installed" ? "not installed"
              : runtime.reason === "update_required" ? "needs an update on the Computer"
                // A reason a newer Server added: shown as sent (when it is a code).
                : runtime.reason ? `not offered (${CHOICE_REASON_RE.test(String(runtime.reason)) ? String(runtime.reason) : "?"})` : "not offered";
          lines.push(`  ${choiceId(runtime.id)}: ${status}`);
          if (runtime.models) lines.push(...choiceModelListLines(runtime.models, "    "));
        }
      }
    }
    if (data.hosted) {
      lines.push("");
      if (!data.hosted.available) lines.push("Hosted by Raft: not available on this server.");
      else if (data.hosted.locked) lines.push("Hosted by Raft: available; the model is decided for this server, so a card cannot suggest one.");
      else {
        lines.push(`Hosted by Raft: available${data.hosted.defaultModel ? ` (default ${choiceId(data.hosted.defaultModel)})` : ""}; models:`);
        lines.push(...data.hosted.models.map((model) => `    ${choiceId(model.id)}`));
      }
    }
    return `${lines.join("\n")}\n`;
  },
  {
    examples: [
      { args: [{ tier: "member", runtimes: [{ id: "claude", displayName: "Claude Code", staticModels: [{ id: "sonnet", label: "Claude Sonnet", efforts: ["low", "medium", "high"] }, { id: "haiku", label: "Claude Haiku" }] }, { id: "codex", displayName: "Codex CLI", staticModels: null }], computers: null, hosted: null }] },
      { args: [{
        tier: "full",
        runtimes: [{ id: "codex", displayName: "Codex CLI", staticModels: null }],
        computers: [{
          name: "mac-mini",
          description: "Browser QA only; no deploys from here.",
          online: true,
          runtimes: [
            { id: "codex", selectable: true, reason: null, models: { state: "cached", fetchedAt: "2026-12-10T16:57:00.000Z", groups: [{ defaultModel: "gpt-6.2-sol", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", efforts: ["low", "medium", "high"], defaultEffort: "low" }] }] } },
            { id: "gemini", selectable: false, reason: "not_installed", models: null },
          ],
        }],
        hosted: { available: true, models: [{ id: "deepseek-flash", label: "DeepSeek Flash" }], defaultModel: "deepseek-flash", locked: false },
      }] },
    ],
  },
);
