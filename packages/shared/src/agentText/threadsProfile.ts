// Canonical thread-list and profile text for agent-facing output (moved
// verbatim from the CLI's commands/thread/_format.ts and
// commands/profile/_format.ts; the CLI wraps these in its axSurface
// registrations and pins the bytes with its snapshot tests).

import type { AgentApiThreadListItem } from "../agentApiContract";
import type { AgentProfileView, HumanProfileView, ProfileCreatedAgentSummary, ProfileView } from "../index";
import { getRuntimeDisplayName, isRuntimeDeprecated } from "../runtimeCatalog";
import { foldAgentOneLineText, indentAgentBodyContinuationLines } from "../agentMessageText";
import { RAFT_MESSAGE_FRAMES_WRITING } from "./attachedFrames";
import { raftOneLineValue } from "./attachedFramesWrite";
import { AGENT_ROW_UNPRINTABLE, formatAgentRowTexts } from "./rowText";
import { FRAMED_ID_RE, FRAMED_SERVER_ROLES, FRAMED_UUID_RE, FRAMED_VERSION_RE, RUNTIME_CONTEXT_HOSTNAME, framedAccount, framedField, framedList, framedRole, framedText, framedWord } from "./server";

/** Renders a runtime id for display; defaults to the product name plus a deprecation suffix. */
export type AgentRuntimeLabel = (runtimeId: string) => string;

/**
 * Runtime label for identity display in agent-facing output: product name plus
 * lifecycle status. Agent-facing text is English-only, so the suffix is literal
 * here; the web surface renders the same status from the i18n catalog.
 */
export function agentRuntimeLabelWithStatus(runtimeId: string): string {
  const name = getRuntimeDisplayName(runtimeId);
  return isRuntimeDeprecated(runtimeId) ? `${name} (deprecated)` : name;
}

export interface AgentProfileTextOptions {
  runtimeLabel?: AgentRuntimeLabel;
}

function formatDoneSuffix(thread: AgentApiThreadListItem): string {
  return thread.doneAt ? `, doneAt=${thread.doneAt}` : "";
}

/** Followed thread list for the bound agent, including exact thread targets. */
export function formatAgentThreadList(threads: AgentApiThreadListItem[]): string {
  if (threads.length === 0) return "No followed threads.";
  return [
    `Followed threads (${threads.length}):`,
    ...threads.map((thread) =>
      // Both hold a channel's name as the Server stores it: one with a line break is not printed (raftOneLineValue).
      `- ${raftOneLineValue(thread.target)} (${thread.threadChannelId}, parent=${raftOneLineValue(thread.parentChannelRef)}, followedAt=${thread.followedAt}, reason=${thread.reason}${formatDoneSuffix(thread)})`,
    ),
  ].join("\n");
}

function formatCreatedAgents(createdAgents: ProfileCreatedAgentSummary[], runtimeLabel: AgentRuntimeLabel): string[] {
  if (createdAgents.length === 0) {
    return ["- Created Agents: none"];
  }

  return [
    `- Created Agents (${createdAgents.length}):`,
    ...createdAgents.map((createdAgent) => (
      `  - @${createdAgent.name} (${runtimeLabel(createdAgent.runtime)}, ${createdAgent.status})`
    )),
  ];
}

function formatHumanProfile(profile: HumanProfileView, runtimeLabel: AgentRuntimeLabel): string {
  const lines = [
    "## Profile",
    "",
    "- Type: human",
    `- Handle: @${profile.name}`,
    `- Display Name: ${profile.displayName ? foldAgentOneLineText(profile.displayName) : "(none)"}`,
    `- Description: ${profile.description ? indentAgentBodyContinuationLines(profile.description) : "(none)"}`,
    `- Membership: ${profile.membershipStatus}`,
  ];

  if (profile.role) lines.push(`- Role: ${profile.role}`);
  if (profile.joinedAt) lines.push(`- Joined: ${profile.joinedAt}`);
  if (profile.email) lines.push(`- Email: ${profile.email}`);

  return [...lines, ...formatCreatedAgents(profile.createdAgents, runtimeLabel)].join("\n");
}

function formatCreator(profile: AgentProfileView): string | null {
  if (!profile.creator) return null;
  return profile.creator.displayName
    ? `${foldAgentOneLineText(profile.creator.displayName)} (@${profile.creator.name})`
    : `@${profile.creator.name}`;
}

function formatAgentProfileCard(profile: AgentProfileView, runtimeLabel: AgentRuntimeLabel): string {
  const lines = [
    "## Profile",
    "",
    "- Type: agent",
    `- Handle: @${profile.name}`,
    `- Display Name: ${profile.displayName ? foldAgentOneLineText(profile.displayName) : "(none)"}`,
    `- Description: ${profile.description ? indentAgentBodyContinuationLines(profile.description) : "(none)"}`,
    `- Status: ${profile.status}`,
    `- Role: ${profile.serverRole}`,
    `- Runtime: ${runtimeLabel(profile.runtime)}`,
    `- Model: ${profile.model}`,
    `- Reasoning: ${profile.reasoningEffort ?? "medium"}`,
  ];

  if (profile.executionMode) lines.push(`- Execution: ${profile.executionMode}`);
  if (profile.computerName || profile.computerId) {
    const label = profile.computerName && profile.computerId
      ? `${profile.computerName} (${profile.computerId})`
      : profile.computerName ?? profile.computerId;
    lines.push(`- Computer: ${label}`);
  }
  if (profile.computerHostname) lines.push(`- Hostname: ${profile.computerHostname}`);
  if (profile.daemonVersion) lines.push(`- Daemon: v${profile.daemonVersion}`);
  lines.push(`- Created: ${profile.createdAt}`);
  if (profile.deletedAt) lines.push(`- Deleted At: ${profile.deletedAt}`);
  const creator = formatCreator(profile);
  if (creator) lines.push(`- Creator: ${creator}`);

  return [...lines, ...formatCreatedAgents(profile.createdAgents, runtimeLabel)].join("\n");
}

/**
 * Agent/human profile card. `frames` (default: the writers' switch,
 * RAFT_MESSAGE_FRAMES_WRITING): the frames writing below.
 */
export function formatAgentProfile(profile: ProfileView, options: AgentProfileTextOptions = {}, frames: boolean = RAFT_MESSAGE_FRAMES_WRITING): string {
  const runtimeLabel = options.runtimeLabel ?? agentRuntimeLabelWithStatus;
  if (frames) {
    return (profile.kind === "human"
      ? framedHumanProfile(profile, runtimeLabel)
      : framedAgentProfileCard(profile, runtimeLabel));
  }
  return (profile.kind === "human"
    ? formatHumanProfile(profile, runtimeLabel)
    : formatAgentProfileCard(profile, runtimeLabel));
}

// ---- The frames writing (RAFT_MESSAGE_FRAMES_WRITING on, #wg-ax:#106)
//
// A field's own line is Raft's and holds a closed value: a handle that is
// one, a status / role / membership of its set, an id, a version, a time. A
// display name, a description and a Computer's name stand on their own
// lines under the field's label, every line behind `  │ `, unchanged
// (neither folded to one line nor cut). A value that is not of its closed
// type is quoted under its label where it is a text worth reading (a model,
// a hostname, an email), and `?` where the line cannot go without it.

const FRAMED_MEMBERSHIP: ReadonlySet<string> = new Set(["active", "left", "removed"]);
/** A time as the Server sends one (`2026-08-31T08:00:00.000Z`). */
const FRAMED_ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
/** An address with nothing in it a reader could take for the end of a word or of the line: no space, quote, bracket or break. */
const FRAMED_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}$/;

/** A value on its label's line when it is of the closed type; any other text quoted under the label; `?` when there is no text to quote. */
function framedClosedOrQuoted(label: string, value: unknown, closed: RegExp): string[] {
  if (typeof value === "string" && closed.test(value)) return [`${label}: ${value}`];
  const quoted = framedField(label, value);
  return quoted.length > 0 ? quoted : [`${label}: ${AGENT_ROW_UNPRINTABLE}`];
}

/** A text under its label, or the label with `(none)`. */
function framedTextOrNone(label: string, text: unknown): string[] {
  const quoted = framedField(label, text);
  return quoted.length > 0 ? quoted : [`${label}: (none)`];
}

function framedTime(value: unknown): string {
  return typeof value === "string" && FRAMED_ISO_TIME_RE.test(value) ? value : AGENT_ROW_UNPRINTABLE;
}

/** A runtime's name as the catalog (or a caller's label) writes them: `Claude Code`, `Gemini CLI (deprecated)`. */
const FRAMED_RUNTIME_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,79}$/;

/** A runtime as a line names it, when its id is one: the label for the id when the label is a name, else the id itself (a runtime the catalog does not know). */
function framedRuntime(runtime: unknown, runtimeLabel: AgentRuntimeLabel): string | null {
  if (typeof runtime !== "string" || !FRAMED_ID_RE.test(runtime)) return null;
  const label: unknown = runtimeLabel(runtime);
  return typeof label === "string" && FRAMED_RUNTIME_LABEL_RE.test(label) ? label : runtime;
}

/** The lines every profile starts with: who it is, then the two texts they wrote. */
function framedProfileHead(profile: { name?: unknown; displayName?: unknown; description?: unknown }, type: "human" | "agent"): string[] {
  const named = framedAccount(profile.name);
  return [
    "## Profile",
    "",
    `- Type: ${type}`,
    `- Handle: ${named.label}`,
    ...named.texts.flatMap((entry) => framedField("- Name", entry.text)),
    ...framedTextOrNone("- Display Name", profile.displayName),
    ...framedTextOrNone("- Description", profile.description),
  ];
}

function framedCreatedAgents(listed: unknown, runtimeLabel: AgentRuntimeLabel): string[] {
  const createdAgents = framedList(listed as ProfileCreatedAgentSummary[] | null | undefined);
  if (createdAgents.length === 0) return ["- Created Agents: none"];
  return [
    `- Created Agents (${createdAgents.length}):`,
    ...createdAgents.flatMap((createdAgent: Partial<ProfileCreatedAgentSummary> | null) => {
      const named = framedAccount(createdAgent?.name);
      const runtime = framedRuntime(createdAgent?.runtime, runtimeLabel) ?? AGENT_ROW_UNPRINTABLE;
      return [
        `  - ${named.label} (${runtime}, ${framedWord(createdAgent?.status) ?? AGENT_ROW_UNPRINTABLE})`,
        ...formatAgentRowTexts(named.texts),
      ];
    }),
  ];
}

function framedHumanProfile(profile: HumanProfileView, runtimeLabel: AgentRuntimeLabel): string {
  const membership: unknown = profile.membershipStatus;
  const lines = [
    ...framedProfileHead(profile, "human"),
    `- Membership: ${typeof membership === "string" && FRAMED_MEMBERSHIP.has(membership) ? membership : AGENT_ROW_UNPRINTABLE}`,
  ];
  if (profile.role) lines.push(`- Role: ${framedRole(profile.role, FRAMED_SERVER_ROLES)}`);
  if (profile.joinedAt) lines.push(`- Joined: ${framedTime(profile.joinedAt)}`);
  if (profile.email) lines.push(...framedClosedOrQuoted("- Email", profile.email, FRAMED_EMAIL_RE));
  return [...lines, ...framedCreatedAgents(profile.createdAgents, runtimeLabel)].join("\n");
}

function framedAgentProfileCard(profile: AgentProfileView, runtimeLabel: AgentRuntimeLabel): string {
  const lines = [
    ...framedProfileHead(profile, "agent"),
    `- Status: ${framedWord(profile.status) ?? AGENT_ROW_UNPRINTABLE}`,
    // Today's writing prints `null` for an agent with no server role.
    `- Role: ${framedRole(profile.serverRole, FRAMED_SERVER_ROLES) ?? "null"}`,
  ];
  const runtime = framedRuntime(profile.runtime, runtimeLabel);
  lines.push(...(runtime ? [`- Runtime: ${runtime}`] : framedClosedOrQuoted("- Runtime", profile.runtime, FRAMED_ID_RE)));
  lines.push(...framedClosedOrQuoted("- Model", profile.model, FRAMED_ID_RE));
  lines.push(`- Reasoning: ${framedWord(profile.reasoningEffort ?? "medium") ?? AGENT_ROW_UNPRINTABLE}`);
  if (profile.executionMode) lines.push(`- Execution: ${framedWord(profile.executionMode) ?? AGENT_ROW_UNPRINTABLE}`);
  if (profile.computerId) lines.push(...framedClosedOrQuoted("- Computer ID", profile.computerId, FRAMED_UUID_RE));
  lines.push(...framedField("- Computer name", profile.computerName));
  if (profile.computerHostname) lines.push(...framedClosedOrQuoted("- Hostname", profile.computerHostname, RUNTIME_CONTEXT_HOSTNAME));
  if (profile.daemonVersion) lines.push(...(typeof profile.daemonVersion === "string" && FRAMED_VERSION_RE.test(profile.daemonVersion) ? [`- Daemon: v${profile.daemonVersion}`] : framedClosedOrQuoted("- Daemon", profile.daemonVersion, FRAMED_VERSION_RE)));
  lines.push(`- Created: ${framedTime(profile.createdAt)}`);
  if (profile.deletedAt) lines.push(`- Deleted At: ${framedTime(profile.deletedAt)}`);
  const creator: { name?: unknown; displayName?: unknown } | null = profile.creator && typeof profile.creator === "object" ? profile.creator : null;
  if (creator) {
    const named = framedAccount(creator.name);
    lines.push(`- Creator: ${named.label}`, ...formatAgentRowTexts([...named.texts, ...framedText("display name", creator.displayName)]));
  }
  return [...lines, ...framedCreatedAgents(profile.createdAgents, runtimeLabel)].join("\n");
}
