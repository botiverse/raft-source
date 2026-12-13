/**
 * What the account model's surfaces say, worked out from the server's answer (mcpAccountModelApi.ts) and the agent
 * store: names, the order of the rows, what removing an account leaves each Agent with, and a give's outcome as lines.
 * Pure: no permission is worked out here (every button follows the answer's own `can*` flags; what connecting may
 * still add only narrows them).
 */
import type { IntlShape } from "react-intl";
import type { MessageId } from "../../../../i18n/messages";
import type { McpGiveOutcome, McpModelAccountsView, McpModelAgentUses, McpModelPersonalAccount, McpModelSharedAccount, McpSharedAccountChange } from "./mcpAccountModelApi";

/**
 * The Apps page's address names the account row an Agent's 「›」 points at (`shared`, or a personal account's id), next
 * to the App's own `?mcp_app=`.
 */
export const MCP_MODEL_ACCOUNT_PARAM = "mcp_account";

/** More personal accounts than this fold into "还有 N 个人的账号". */
export const MCP_MODEL_PERSONAL_SHOWN = 5;

/**
 * The section's boxed lists (raft-ui ListRowGroup) draw their hairlines edge to edge, both sides: the group sets
 * raft-ui's `--list-row-rule-start` on its rows, as AdminsSection does, instead of the row's 16px inset.
 */
export const MCP_MODEL_GROUP_CLASS = "[&>[data-slot=list-row]]:[--list-row-rule-start:0px]";

/**
 * The App's shared accounts (round 2), the default first, then the others oldest first. An older answer with no
 * `sharedAccounts` reads as its one `shared`; a field it lacks reads as nothing (no Agents named, nothing allowed).
 */
export function mcpModelSharedAccounts(view: Pick<McpModelAccountsView, "shared" | "sharedAccounts">): McpModelSharedAccount[] {
  const listed = view.sharedAccounts ?? (view.shared ? [{ ...view.shared, isDefault: true }] : []);
  return listed
    .map((account) => ({
      ...account,
      isDefault: account.isDefault === true,
      agents: Array.isArray(account.agents) ? account.agents : [],
      hiddenAgentCount: typeof account.hiddenAgentCount === "number" ? account.hiddenAgentCount : 0,
      canEditAgents: account.canEditAgents === true,
      canMakeDefault: account.canMakeDefault === true,
      removalLeavesWithoutAccount: Array.isArray(account.removalLeavesWithoutAccount) ? account.removalLeavesWithoutAccount : [],
    }))
    .sort((a, b) => (a.isDefault !== b.isDefault ? (a.isDefault ? -1 : 1) : (a.createdAt ?? "").localeCompare(b.createdAt ?? "")));
}

/**
 * What 「连接账号」 can still connect, from the answer's `can.*` (spec §2). A shared account: the App's first where the
 * viewer may connect one; once there is one, another (`addShared`: 「再加一个共享账号」, round 2) where the server says
 * so. One already there is signed in again (重新登录) or given a new key (替换共享账号) on its own row, never from here.
 * The viewer's own where they may and have none yet; an API-key App has none.
 */
export function mcpModelConnectKinds(view: Pick<McpModelAccountsView, "authMode" | "can" | "shared" | "sharedAccounts" | "personal">): { shared: boolean; addShared: boolean; personal: boolean } {
  const hasShared = mcpModelSharedAccounts(view).length > 0;
  const addShared = hasShared && view.can.addShared === true;
  return {
    shared: hasShared ? addShared : view.can.connectShared,
    addShared,
    personal: view.can.connectPersonal && view.authMode !== "headers" && !view.personal.some((account) => account.isMine),
  };
}

/**
 * An account row's 重新登录 (its row's one button while the sign-in ran out): the shared row's and the personal row's,
 * and what the details' notice focuses when several ran out (McpModelAccountsSection).
 */
export function mcpModelSignInAgainTestId(account: McpModelSharedAccount | McpModelPersonalAccount): string {
  if (!("isDefault" in account)) return `mcp-model-personal-sign-in-${account.accountId}`;
  return account.isDefault ? "mcp-model-shared-sign-in" : `mcp-model-shared-sign-in-${account.accountId}`;
}

/** What the agent store says about an Agent, for its name and face. */
export interface McpModelAgentInfo {
  agentId: string;
  name: string;
  avatarUrl: string | null;
  /** An App's own bot: no use for an account, so never offered in a picker. */
  appBot: boolean;
}

/** The agent store's fields used here. */
export interface McpModelStoreAgent {
  id: string;
  name: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  managedByAppInstallId?: string | null;
}

export type McpModelAgentLookup = (agentId: string) => McpModelAgentInfo;

/** Looks Agents up by id in the agent store (display name, else name); one it doesn't have reads as its id's start. */
export function mcpModelAgentLookup(storeAgents: readonly McpModelStoreAgent[]): McpModelAgentLookup {
  const byId = new Map(storeAgents.map((agent) => [agent.id, agent]));
  return (agentId) => {
    const agent = byId.get(agentId);
    return {
      agentId,
      name: agent?.displayName || agent?.name || agentId.slice(0, 8),
      avatarUrl: agent?.avatarUrl ?? null,
      appBot: Boolean(agent?.managedByAppInstallId),
    };
  };
}

/** The viewer's own account first, then the others by their owner's name (one with no name last). */
export function mcpModelPersonalOrder(personal: readonly McpModelPersonalAccount[], locale: string): McpModelPersonalAccount[] {
  return [...personal].sort((a, b) => {
    if (a.isMine !== b.isMine) return a.isMine ? -1 : 1;
    if ((a.owner.displayName === null) !== (b.owner.displayName === null)) return a.owner.displayName === null ? 1 : -1;
    return (a.owner.displayName ?? "").localeCompare(b.owner.displayName ?? "", locale);
  });
}

/** A person's name as the answer sends it; one with no live name (left the server) reads as a former member. */
export function mcpModelPersonName(displayName: string | null | undefined, intl: Pick<IntlShape, "formatMessage">): string {
  return displayName?.trim() || intl.formatMessage({ id: "settings.mcpApp.accounts.formerMember" });
}

/**
 * Where these Agents go once an account is off them (`leaving`: a named shared account they come off, so it isn't
 * where they go): a shared account they are named on, else the default if there is one and they aren't excluded from
 * it, else nowhere; nowhere too where their creator turned the App off. What the confirmation says; the server decides
 * what really happens.
 */
export function mcpModelAfterRemoval(
  view: Pick<McpModelAccountsView, "shared" | "sharedAccounts" | "excludedAgentIds" | "exclusions">,
  agentIds: readonly string[],
  leaving: string | null = null,
): { toShared: string[]; toNone: string[] } {
  const accounts = mcpModelSharedAccounts(view);
  const hasDefault = accounts.some((account) => account.isDefault && account.accountId !== leaving);
  const named = new Set(accounts.filter((account) => !account.isDefault && account.accountId !== leaving).flatMap((account) => account.agents.map((agent) => agent.agentId)));
  const excluded = new Set(view.excludedAgentIds);
  const creatorOff = new Set((view.exclusions ?? []).filter((exclusion) => exclusion.creatorOff === true).map((exclusion) => exclusion.agentId));
  const toShared: string[] = [];
  const toNone: string[] = [];
  for (const agentId of agentIds) {
    if (!creatorOff.has(agentId) && (named.has(agentId) || (hasDefault && !excluded.has(agentId)))) toShared.push(agentId);
    else toNone.push(agentId);
  }
  return { toShared, toNone };
}

type Intl = Pick<IntlShape, "formatMessage" | "formatList">;

/** Who the default shared account (and a no-sign-in App) reaches: 「全部 Agent」 or 「全部 Agent，除了 Rex、Iris」. */
export function mcpModelReachText(excludedAgentIds: readonly string[], nameOf: (agentId: string) => string, intl: Intl): string {
  return excludedAgentIds.length === 0
    ? intl.formatMessage({ id: "mcpModel.reach.all" })
    : intl.formatMessage({ id: "mcpModel.reach.allExcept" }, { names: intl.formatList(excludedAgentIds.map(nameOf), { type: "conjunction" }) });
}

/**
 * A shared account row's line (round 2): the default reaches everyone but the excluded; a named one 「只给 Rex、Iris」,
 * then 「，还有 N 个你看不到的」 for the ones the viewer can't see, or 「还没给任何 Agent」 when none is named.
 */
export function mcpModelSharedRowDescription(
  account: Pick<McpModelSharedAccount, "isDefault" | "agents" | "hiddenAgentCount">,
  excludedAgentIds: readonly string[],
  nameOf: (agentId: string) => string,
  intl: Intl,
): string {
  if (account.isDefault) return mcpModelReachText(excludedAgentIds, nameOf, intl);
  const hidden = Math.max(0, account.hiddenAgentCount);
  if (account.agents.length === 0) {
    return hidden > 0
      ? intl.formatMessage({ id: "mcpModel.shared.namedHiddenOnly" }, { count: hidden })
      : intl.formatMessage({ id: "mcpModel.shared.namedNone" });
  }
  const names = intl.formatList(account.agents.map((agent) => nameOf(agent.agentId)), { type: "conjunction" });
  return hidden > 0
    ? intl.formatMessage({ id: "mcpModel.shared.namedOnlyHidden" }, { names, count: hidden })
    : intl.formatMessage({ id: "mcpModel.shared.namedOnly" }, { names });
}

/**
 * What a shared account is called where it must be told apart from the App's others (its ⋯, its 选择 Agent, the 设为默认
 * and 移除 confirmations): its sign-in label where no other shared account has the same one (`labeled`); otherwise, and
 * for an API key (no label), its own description: 「默认共享账号」, or 「共享账号（只给 Rex、Iris）」 with the row line's
 * folding (the hidden ones counted, 「还没给任何 Agent」).
 */
export function mcpModelSharedAccountName(
  account: Pick<McpModelSharedAccount, "accountId" | "isDefault" | "label" | "agents" | "hiddenAgentCount">,
  accounts: readonly Pick<McpModelSharedAccount, "accountId" | "label">[],
  authMode: McpModelAccountsView["authMode"],
  nameOf: (agentId: string) => string,
  intl: Intl,
): { name: string; labeled: boolean } {
  const labelOf = (item: Pick<McpModelSharedAccount, "label">) => (authMode === "oauth" ? item.label?.trim() || null : null);
  const label = labelOf(account);
  if (label && !accounts.some((item) => item.accountId !== account.accountId && labelOf(item) === label)) return { name: label, labeled: true };
  if (account.isDefault) return { name: intl.formatMessage({ id: "mcpModel.shared.nameDefault" }), labeled: false };
  const hidden = Math.max(0, account.hiddenAgentCount);
  if (account.agents.length === 0) {
    return {
      name: hidden > 0
        ? intl.formatMessage({ id: "mcpModel.shared.nameNamedHiddenOnly" }, { count: hidden })
        : intl.formatMessage({ id: "mcpModel.shared.nameNamedNone" }),
      labeled: false,
    };
  }
  const names = intl.formatList(account.agents.map((agent) => nameOf(agent.agentId)), { type: "conjunction" });
  return {
    name: hidden > 0
      ? intl.formatMessage({ id: "mcpModel.shared.nameNamedOnlyHidden" }, { names, count: hidden })
      : intl.formatMessage({ id: "mcpModel.shared.nameNamedOnly" }, { names }),
    labeled: false,
  };
}

/** Whether a shared account the Agent uses is one it is named on (round 2), not the default. */
export function mcpModelUsesNamedShared(uses: McpModelAgentUses): uses is Extract<McpModelAgentUses, { kind: "shared" }> & { accountId: string } {
  return uses.kind === "shared" && uses.isDefault === false && typeof uses.accountId === "string";
}

/**
 * Which shared account an Agent uses, in Agent › 应用's words: the default 「用共享账号」; one it is named on by its label
 * 「用共享账号（ops@acme.com）」 (#18281), or 「用共享账号（点名给它的）」 when the answer has no label for the viewer (an
 * API key, or an older server that doesn't send one).
 */
export function mcpModelSharedUsesText(uses: Extract<McpModelAgentUses, { kind: "shared" }>, intl: Pick<IntlShape, "formatMessage">): string {
  if (!mcpModelUsesNamedShared(uses)) return intl.formatMessage({ id: "mcpModel.agentApp.usesShared" });
  const label = typeof uses.label === "string" ? uses.label.trim() : "";
  return label
    ? intl.formatMessage({ id: "mcpModel.agentApp.usesSharedLabel" }, { label })
    : intl.formatMessage({ id: "mcpModel.agentApp.usesSharedNamed" });
}

/** Past this many names an impact list folds to 「Rex、Iris 等 N 个」. */
export const MCP_MODEL_IMPACT_NAMES_SHOWN = 5;

/**
 * The Agents an impact names: the ones the viewer can see (past five 「Rex、Iris 等 N 个」), then 「还有 K 个你看不到的」
 * for the rest of `total`. Null when the viewer can see none of them (the sentence then gives the count alone).
 */
export function mcpModelImpactNames(ids: readonly string[], total: number, nameOf: (agentId: string) => string, intl: Intl): string | null {
  if (ids.length === 0) return null;
  const listed = ids.length > MCP_MODEL_IMPACT_NAMES_SHOWN
    ? intl.formatMessage({ id: "mcpModel.impact.namesFolded" }, { first: nameOf(ids[0]!), second: nameOf(ids[1]!), count: ids.length, rest: ids.length - 2 })
    : intl.formatList(ids.map(nameOf), { type: "conjunction" });
  const hidden = total - ids.length;
  return hidden > 0 ? intl.formatMessage({ id: "mcpModel.impact.withHidden" }, { names: listed, count: hidden }) : listed;
}

/** What is being confirmed: making a shared account the default, or removing a named one or the default. */
export type McpModelSharedChangeKind = "make-default" | "remove-named" | "remove-default";

/**
 * A shared-account change's impact in sentences, from its dry run (round 2; Kirby's design §4): who moves to which
 * account and who can no longer use the App, naming the Agents the viewer can see and counting the others. Nothing to
 * say (no Agent affected): no lines, and the dialog asks its plain question.
 * - make-default: 「{n} 个 Agent 会改用这个账号：…」, 「{m} 个 Agent 会用不了 {app}：…」, and for Agents named on it that
 *   are excluded from the default why they lose it. When every Agent that loses it is one of those, one sentence that
 *   names each once: 「Scout 会用不了 {app}：它被排除在默认账号之外，之前是被点名用这个账号的。」
 * - remove-named: 「{n} 个 Agent 会改用默认账号」 (another account, with no default), 「{m} 个 Agent 会用不了 {app}」.
 * - remove-default, with other shared accounts left: 「移除后 {app} 没有默认账号，{m} 个 Agent 会用不了，直到管理员把另一个
 *   共享账号设为默认。」 (the Agents from the answer's `removalLeavesWithoutAccount` when the dry run names none); with
 *   none left, as remove-named.
 */
export function mcpModelImpactLines(input: {
  kind: McpModelSharedChangeKind;
  change: Pick<McpSharedAccountChange, "impact" | "excludedNamedDropped">;
  appName: string;
  /** remove-named: whether the App has a default for the Agents to fall back to. */
  hasDefault: boolean;
  /** remove-default: whether other shared accounts stay (the App is then left without a default). */
  othersRemain: boolean;
  /** remove-default: the visible Agents the answer says would have no account (used when the dry run names none). */
  leavesWithoutAccount?: readonly string[];
  nameOf: (agentId: string) => string;
  intl: Intl;
}): string[] {
  const { kind, change, appName: app, nameOf, intl } = input;
  const { impact } = change;
  const sentence = (withList: MessageId, countOnly: MessageId, ids: readonly string[], count: number) => {
    const names = mcpModelImpactNames(ids, count, nameOf, intl);
    return names === null
      ? intl.formatMessage({ id: countOnly }, { count, app })
      : intl.formatMessage({ id: withList }, { count, app, names });
  };
  const lines: string[] = [];
  const lost = () => {
    if (impact.lostAccess > 0) lines.push(sentence("mcpModel.impact.lost", "mcpModel.impact.lostCount", impact.lostAccessAgentIds, impact.lostAccess));
  };
  if (kind === "make-default") {
    if (impact.changedAccount > 0) lines.push(sentence("mcpModel.impact.toThis", "mcpModel.impact.toThisCount", impact.changedAccountAgentIds, impact.changedAccount));
    const dropped = change.excludedNamedDropped;
    if (dropped && dropped.count > 0 && mcpModelOnlyDroppedLost(impact, dropped)) {
      // Every Agent losing the App lost it for the same reason: one sentence, each name once.
      lines.push(sentence("mcpModel.impact.lostDropped", "mcpModel.impact.lostDroppedCount", impact.lostAccessAgentIds, impact.lostAccess));
      return lines;
    }
    lost();
    if (dropped && dropped.count > 0) lines.push(sentence("mcpModel.impact.droppedNamed", "mcpModel.impact.droppedNamedCount", dropped.agentIds, dropped.count));
    return lines;
  }
  if (kind === "remove-default" && input.othersRemain) {
    const ids = impact.lostAccessAgentIds.length > 0 ? impact.lostAccessAgentIds : (input.leavesWithoutAccount ?? []);
    const count = Math.max(impact.lostAccess, ids.length);
    if (impact.changedAccount > 0) lines.push(sentence("mcpModel.impact.toOther", "mcpModel.impact.toOtherCount", impact.changedAccountAgentIds, impact.changedAccount));
    lines.push(count > 0
      ? sentence("mcpModel.impact.noDefault", "mcpModel.impact.noDefaultCount", ids, count)
      : intl.formatMessage({ id: "mcpModel.impact.noDefaultNone" }, { app }));
    return lines;
  }
  if (impact.changedAccount > 0) {
    const toDefault = kind === "remove-named" && input.hasDefault;
    lines.push(sentence(
      toDefault ? "mcpModel.impact.toDefault" : "mcpModel.impact.toOther",
      toDefault ? "mcpModel.impact.toDefaultCount" : "mcpModel.impact.toOtherCount",
      impact.changedAccountAgentIds,
      impact.changedAccount,
    ));
  }
  lost();
  return lines;
}

/**
 * Whether every Agent a make-default leaves without the App is one dropped from this account's names because the
 * default excludes it: the counts match and each lost Agent the viewer can see is among the dropped.
 */
function mcpModelOnlyDroppedLost(impact: McpSharedAccountChange["impact"], dropped: NonNullable<McpSharedAccountChange["excludedNamedDropped"]>): boolean {
  if (impact.lostAccess <= 0 || impact.lostAccess !== dropped.count) return false;
  const droppedIds = new Set(dropped.agentIds);
  return impact.lostAccessAgentIds.every((agentId) => droppedIds.has(agentId)) && impact.lostAccessAgentIds.length === dropped.agentIds.length;
}

/** What a shared-account change did, for the notice once it is written: what happened, then how many Agents moved or lost the App. */
export function mcpModelSharedChangeDoneLines(kind: McpModelSharedChangeKind, change: Pick<McpSharedAccountChange, "impact">, appName: string, intl: Pick<IntlShape, "formatMessage">): string[] {
  const lines = [intl.formatMessage({ id: kind === "make-default" ? "mcpModel.outcome.madeDefault" : "mcpModel.outcome.sharedRemoved" })];
  if (change.impact.changedAccount > 0) lines.push(intl.formatMessage({ id: "mcpModel.outcome.changedAccount" }, { count: change.impact.changedAccount }));
  if (change.impact.lostAccess > 0) lines.push(intl.formatMessage({ id: "mcpModel.outcome.lostAccess" }, { count: change.impact.lostAccess, app: appName }));
  return lines;
}

/**
 * Each `notGiven` reason's sentence (PR C: uses_another_personal_account | app_off_for_agent | excluded_by_admin |
 * not_found | unavailable; round 2 adds uses_another_shared_account, and no longer sends excluded_by_admin). The first three say what the request card says (`actionCard.mcpAccountRequest.notGiven.*`).
 */
const NOT_GIVEN_IDS: Record<string, MessageId> = {
  uses_another_personal_account: "actionCard.mcpAccountRequest.notGiven.usesAnotherPersonalAccount",
  uses_another_shared_account: "mcpModel.outcome.notGiven.usesAnotherSharedAccount",
  app_off_for_agent: "actionCard.mcpAccountRequest.notGiven.appOffForAgent",
  excluded_by_admin: "actionCard.mcpAccountRequest.notGiven.excludedByAdmin",
  not_found: "mcpModel.outcome.notGiven.not_found",
  unavailable: "mcpModel.outcome.notGiven.unavailable",
};

/** The sentence for an Agent not given the account: a known reason's own, any other 「没有把你的账号给 {agent}。」. */
export function mcpNotGivenMessageId(reason: string): MessageId {
  return Object.hasOwn(NOT_GIVEN_IDS, reason) ? NOT_GIVEN_IDS[reason]! : "actionCard.mcpAccountRequest.notGiven.other";
}

/** A give's outcome as lines, from the server's answer alone; `warning` when some Agent wasn't given it. */
export function mcpGiveOutcomeLines(
  outcome: McpGiveOutcome,
  nameOf: (agentId: string) => string,
  intl: Pick<IntlShape, "formatMessage" | "formatList">,
): { lines: string[]; warning: boolean } {
  const names = (ids: readonly string[]) => intl.formatList(ids.map(nameOf), { type: "conjunction" });
  const lines: string[] = [];
  if (outcome.given.length > 0) lines.push(intl.formatMessage({ id: "mcpModel.outcome.given" }, { names: names(outcome.given) }));
  for (const item of outcome.notGiven) {
    lines.push(intl.formatMessage({ id: mcpNotGivenMessageId(String(item.reason)) }, { agent: nameOf(item.agentId) }));
  }
  return { lines, warning: outcome.notGiven.length > 0 };
}
