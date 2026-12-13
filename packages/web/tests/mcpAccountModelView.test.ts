import assert from "node:assert/strict";
import { createIntl } from "react-intl";
import type { McpModelAccountsView, McpModelSharedAccount } from "../src/components/settings/mcpApps/accountModel/mcpAccountModelApi";
import {
  mcpModelAfterRemoval,
  mcpModelConnectKinds,
  mcpModelImpactLines,
  mcpModelImpactNames,
  mcpModelSharedAccounts,
  mcpModelSharedAccountName,
  mcpModelSharedChangeDoneLines,
  mcpModelSharedRowDescription,
  mcpModelSharedUsesText,
  mcpNotGivenMessageId,
} from "../src/components/settings/mcpApps/accountModel/mcpAccountModelView";
import { en } from "../src/i18n/messages/en";
import { zhCn } from "../src/i18n/messages/zh-cn";

// #wg-apps-ux:#64 (MCP account model round 2, several shared accounts per App): the words of the shared rows and of
// the 设为默认 / 移除 confirmations, built from the server's answer alone.

const intlEn = createIntl({ locale: "en", messages: en });
const intlZh = createIntl({ locale: "zh-CN", messages: zhCn });
const NAMES: Record<string, string> = { rex: "Rex", iris: "Iris", atlas: "Atlas", scout: "Scout", juno: "Juno", penny: "Penny", mira: "Mira" };
const nameOf = (agentId: string) => NAMES[agentId] ?? agentId;

function shared(overrides: Partial<McpModelSharedAccount> & Pick<McpModelSharedAccount, "accountId">): McpModelSharedAccount {
  return {
    isDefault: false, status: "ready", label: null, signedInBy: null, createdAt: "2026-12-01T00:00:00.000Z", canSignIn: false, canRemove: false,
    agents: [], hiddenAgentCount: 0, canEditAgents: false, canMakeDefault: false, removalLeavesWithoutAccount: [], ...overrides,
  };
}
const active = (agentId: string) => ({ agentId, canTakeOff: false, status: "active" as const });
const impact = (changed: number, changedIds: string[], lost: number, lostIds: string[]) => ({
  impact: { changedAccount: changed, changedAccountAgentIds: changedIds, lostAccess: lost, lostAccessAgentIds: lostIds },
});

test("a shared row's line: the default reaches everyone but the excluded; a named one says whom, the hidden ones counted, or none yet", () => {
  const def = shared({ accountId: "team", isDefault: true });
  assert.equal(mcpModelSharedRowDescription(def, [], nameOf, intlZh), "全部 Agent");
  assert.equal(mcpModelSharedRowDescription(def, ["scout"], nameOf, intlZh), "全部 Agent，除了 Scout");
  const named = shared({ accountId: "ops", agents: [active("rex"), active("iris")] });
  assert.equal(mcpModelSharedRowDescription(named, ["scout"], nameOf, intlZh), "只给 Rex和Iris");
  assert.equal(mcpModelSharedRowDescription(named, [], nameOf, intlEn), "Only for Rex and Iris");
  const hidden = { ...named, hiddenAgentCount: 2 };
  assert.equal(mcpModelSharedRowDescription(hidden, [], nameOf, intlZh), "只给 Rex和Iris，还有 2 个你看不到的");
  assert.equal(mcpModelSharedRowDescription(hidden, [], nameOf, intlEn), "Only for Rex and Iris, and 2 more you can't see");
  assert.equal(mcpModelSharedRowDescription(shared({ accountId: "lab" }), [], nameOf, intlZh), "还没给任何 Agent");
  assert.equal(mcpModelSharedRowDescription(shared({ accountId: "lab" }), [], nameOf, intlEn), "Not given to any agent yet");
  assert.equal(mcpModelSharedRowDescription(shared({ accountId: "lab", hiddenAgentCount: 3 }), [], nameOf, intlZh), "只给 3 个你看不到的 Agent");
});

test("an impact's names: past five they fold to the first two and how many; the ones the viewer can't see are counted; none visible is null", () => {
  assert.equal(mcpModelImpactNames(["rex", "iris"], 2, nameOf, intlZh), "Rex和Iris");
  const six = ["rex", "iris", "atlas", "scout", "juno", "penny"];
  assert.equal(mcpModelImpactNames(six, 6, nameOf, intlZh), "Rex、Iris 等 6 个");
  assert.equal(mcpModelImpactNames(six, 6, nameOf, intlEn), "Rex, Iris and 4 more");
  assert.equal(mcpModelImpactNames(["rex", "iris"], 5, nameOf, intlZh), "Rex和Iris，还有 3 个你看不到的");
  assert.equal(mcpModelImpactNames([], 4, nameOf, intlZh), null);
});

test("a shared account's name where it must be told apart: its label when that is its own, else its description", () => {
  const def = shared({ accountId: "team", isDefault: true, label: "team@acme.com" });
  const ops = shared({ accountId: "ops", label: "ops@acme.com", agents: [active("rex"), active("iris")] });
  const twin = shared({ accountId: "twin", label: "ops@acme.com", agents: [active("scout")], hiddenAgentCount: 2 });
  const lab = shared({ accountId: "lab" });
  const all = [def, ops, twin, lab];
  // A label no other shared account has: the label, as before.
  assert.deepEqual(mcpModelSharedAccountName(def, all, "oauth", nameOf, intlZh), { name: "team@acme.com", labeled: true });
  // Two with the same label: each by its description.
  assert.deepEqual(mcpModelSharedAccountName(ops, all, "oauth", nameOf, intlZh), { name: "共享账号（只给 Rex和Iris）", labeled: false });
  assert.deepEqual(mcpModelSharedAccountName(ops, all, "oauth", nameOf, intlEn), { name: "Shared account (only for Rex and Iris)", labeled: false });
  assert.equal(mcpModelSharedAccountName(twin, all, "oauth", nameOf, intlZh).name, "共享账号（只给 Scout，还有 2 个你看不到的）");
  assert.equal(mcpModelSharedAccountName(twin, all, "oauth", nameOf, intlEn).name, "Shared account (only for Scout, and 2 more you can't see)");
  // No label: an empty list, the hidden ones only.
  assert.equal(mcpModelSharedAccountName(lab, all, "oauth", nameOf, intlZh).name, "共享账号（还没给任何 Agent）");
  assert.equal(mcpModelSharedAccountName(lab, all, "oauth", nameOf, intlEn).name, "Shared account (not given to any agent yet)");
  assert.equal(mcpModelSharedAccountName({ ...lab, hiddenAgentCount: 1 }, all, "oauth", nameOf, intlEn).name, "Shared account (only for 1 agent you can't see)");
  // An API key has no label to show: the default by what it is.
  assert.deepEqual(mcpModelSharedAccountName(def, all, "headers", nameOf, intlZh), { name: "默认共享账号", labeled: false });
  assert.equal(mcpModelSharedAccountName(def, all, "headers", nameOf, intlEn).name, "Default shared account");
  assert.equal(mcpModelSharedAccountName(ops, all, "headers", nameOf, intlZh).name, "共享账号（只给 Rex和Iris）");
});

test("设为默认's impact: who switches to it, who loses the App and why the excluded named ones do; nothing affected says nothing", () => {
  const base = { appName: "Notion", hasDefault: true, othersRemain: true, nameOf };
  // Every Agent that loses the App was dropped for being excluded: one sentence, each name once.
  assert.deepEqual(mcpModelImpactLines({
    ...base,
    kind: "make-default",
    change: { ...impact(4, ["atlas", "penny", "mira"], 1, ["scout"]), excludedNamedDropped: { count: 1, agentIds: ["scout"] } },
    intl: intlZh,
  }), [
    "4 个 Agent 会改用这个账号：Atlas、Penny和Mira，还有 1 个你看不到的。",
    "Scout 会用不了 Notion：它被排除在默认账号之外，之前是被点名用这个账号的。",
  ]);
  const twoDropped = { ...impact(0, [], 2, ["scout", "rex"]), excludedNamedDropped: { count: 2, agentIds: ["scout", "rex"] } };
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "make-default", change: twoDropped, intl: intlZh }), [
    "Scout和Rex 会用不了 Notion：它们被排除在默认账号之外，之前是被点名用这个账号的。",
  ]);
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "make-default", change: twoDropped, intl: intlEn }), [
    "Scout and Rex won't be able to use Notion: they're excluded from the default account and were named on this account before.",
  ]);
  assert.deepEqual(mcpModelImpactLines({
    ...base,
    kind: "make-default",
    change: { ...impact(0, [], 1, ["scout"]), excludedNamedDropped: { count: 1, agentIds: ["scout"] } },
    intl: intlEn,
  }), ["Scout won't be able to use Notion: it's excluded from the default account and was named on this account before."]);
  // None of them visible: the count, still one sentence.
  assert.deepEqual(mcpModelImpactLines({
    ...base,
    kind: "make-default",
    change: { ...impact(0, [], 2, []), excludedNamedDropped: { count: 2, agentIds: [] } },
    intl: intlZh,
  }), ["2 个 Agent 会用不了 Notion：它们被排除在默认账号之外，之前是被点名用这个账号的。"]);
  // A mix (Rex loses it for another reason): the two sentences.
  assert.deepEqual(mcpModelImpactLines({
    ...base,
    kind: "make-default",
    change: { ...impact(0, [], 2, ["scout", "rex"]), excludedNamedDropped: { count: 1, agentIds: ["scout"] } },
    intl: intlZh,
  }), [
    "2 个 Agent 会用不了 Notion：Scout和Rex。",
    "其中 Scout 被排除在默认账号之外，之前是被点名用这个账号的。",
  ]);
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "make-default", change: impact(2, ["rex", "iris"], 0, []), intl: intlEn }), [
    "2 agents will switch to this account: Rex and Iris.",
  ]);
  // Only Agents the viewer can't see: the count alone.
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "make-default", change: impact(3, [], 0, []), intl: intlZh }), ["3 个 Agent 会改用这个账号。"]);
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "make-default", change: impact(0, [], 0, []), intl: intlZh }), []);
});

test("移除 a named account: its Agents go to the default (another account when there is none) or lose the App", () => {
  const base = { appName: "Notion", othersRemain: true, nameOf, intl: intlZh };
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "remove-named", hasDefault: true, change: impact(2, ["rex", "iris"], 1, ["scout"]) }), [
    "2 个 Agent 会改用默认账号：Rex和Iris。",
    "1 个 Agent 会用不了 Notion：Scout。",
  ]);
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "remove-named", hasDefault: false, change: impact(1, ["rex"], 0, []) }), [
    "1 个 Agent 会改用别的账号：Rex。",
  ]);
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "remove-named", hasDefault: true, change: impact(0, [], 0, []) }), []);
});

test("移除 the default with others left: the App has no default until an admin sets one, naming who loses it (the answer's list when the dry run names none)", () => {
  const base = { appName: "Notion", hasDefault: true, nameOf };
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "remove-default", othersRemain: true, change: impact(0, [], 3, ["atlas", "penny"]), intl: intlZh }), [
    "移除后 Notion 没有默认账号，3 个 Agent 会用不了，直到管理员把另一个共享账号设为默认：Atlas和Penny，还有 1 个你看不到的。",
  ]);
  assert.deepEqual(mcpModelImpactLines({
    ...base, kind: "remove-default", othersRemain: true, change: impact(0, [], 0, []), leavesWithoutAccount: ["juno"], intl: intlZh,
  }), ["移除后 Notion 没有默认账号，1 个 Agent 会用不了，直到管理员把另一个共享账号设为默认：Juno。"]);
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "remove-default", othersRemain: true, change: impact(0, [], 0, []), intl: intlEn }), [
    "Once it's removed, Notion has no default account until an admin makes another shared account the default.",
  ]);
  // The App's only shared account: who loses it, as for any other removal.
  assert.deepEqual(mcpModelImpactLines({ ...base, kind: "remove-default", othersRemain: false, change: impact(0, [], 2, ["atlas", "penny"]), intl: intlZh }), [
    "2 个 Agent 会用不了 Notion：Atlas和Penny。",
  ]);
});

test("what a shared-account change did, for the notice", () => {
  assert.deepEqual(mcpModelSharedChangeDoneLines("make-default", impact(4, [], 1, []), "Notion", intlZh), [
    "它现在是默认的共享账号。",
    "4 个 Agent 改用了别的账号。",
    "1 个 Agent 现在用不了 Notion。",
  ]);
  assert.deepEqual(mcpModelSharedChangeDoneLines("remove-named", impact(0, [], 0, []), "Notion", intlEn), ["Shared account removed."]);
});

test("the shared accounts: the default first, then the named ones oldest first; an older answer reads as its one `shared`", () => {
  const def = shared({ accountId: "team", isDefault: true, createdAt: "2026-12-03T00:00:00.000Z" });
  const ops = shared({ accountId: "ops", createdAt: "2026-11-01T00:00:00.000Z" });
  const lab = shared({ accountId: "lab", createdAt: "2026-11-20T00:00:00.000Z" });
  assert.deepEqual(mcpModelSharedAccounts({ shared: def, sharedAccounts: [lab, def, ops] }).map((account) => account.accountId), ["team", "ops", "lab"]);
  // Round 1's answer: one shared account, the default, with no list.
  const older = { accountId: "team", status: "ready", label: null, signedInBy: null, canSignIn: true, canRemove: true } as unknown as McpModelSharedAccount;
  const [only] = mcpModelSharedAccounts({ shared: older });
  assert.equal(only?.isDefault, true);
  assert.deepEqual(only?.agents, []);
  assert.equal(only?.hiddenAgentCount, 0);
  assert.deepEqual(mcpModelSharedAccounts({ shared: null }), []);
});

test("连接账号's shared choice: the App's first where connectShared, then another only where addShared", () => {
  const view = (overrides: Partial<McpModelAccountsView>): Pick<McpModelAccountsView, "authMode" | "can" | "shared" | "sharedAccounts" | "personal"> => ({
    authMode: "oauth", can: { connectShared: true, connectPersonal: false, manageExclusions: true }, shared: null, sharedAccounts: [], personal: [], ...overrides,
  });
  assert.deepEqual(mcpModelConnectKinds(view({})), { shared: true, addShared: false, personal: false });
  const def = shared({ accountId: "team", isDefault: true });
  assert.deepEqual(mcpModelConnectKinds(view({ shared: def, sharedAccounts: [def] })), { shared: false, addShared: false, personal: false });
  const can = { connectShared: true, connectPersonal: false, manageExclusions: true, addShared: true };
  assert.deepEqual(mcpModelConnectKinds(view({ can, shared: def, sharedAccounts: [def] })), { shared: true, addShared: true, personal: false });
  // No default, only named ones: adding one never replaces anything.
  const ops = shared({ accountId: "ops" });
  assert.deepEqual(mcpModelConnectKinds(view({ can, shared: null, sharedAccounts: [ops] })), { shared: true, addShared: true, personal: false });
});

test("where Agents go once an account is off them: a named shared account first, the default unless excluded, nowhere when their creator turned the App off", () => {
  const def = shared({ accountId: "team", isDefault: true });
  const ops = shared({ accountId: "ops", agents: [active("rex"), active("scout")] });
  const view: Pick<McpModelAccountsView, "shared" | "sharedAccounts" | "excludedAgentIds" | "exclusions"> = {
    shared: def,
    sharedAccounts: [def, ops],
    excludedAgentIds: ["scout", "juno", "mira"],
    exclusions: [
      { agentId: "scout", setBy: "admin", adminExcluded: true, creatorOff: false },
      { agentId: "juno", setBy: "admin", adminExcluded: true, creatorOff: false },
      { agentId: "mira", setBy: "creator", adminExcluded: false, creatorOff: true },
    ],
  };
  // Scout is excluded from the default but named on ops: named beats the exclusion.
  assert.deepEqual(mcpModelAfterRemoval(view, ["atlas", "scout", "juno", "mira"]), { toShared: ["atlas", "scout"], toNone: ["juno", "mira"] });
  // Coming off ops itself: Rex falls back to the default, Scout (excluded) to nothing.
  assert.deepEqual(mcpModelAfterRemoval(view, ["rex", "scout"], "ops"), { toShared: ["rex"], toNone: ["scout"] });
  // No default: only a named account keeps them.
  assert.deepEqual(mcpModelAfterRemoval({ ...view, shared: null, sharedAccounts: [ops] }, ["atlas", "rex"]), { toShared: ["rex"], toNone: ["atlas"] });
});

test("a named list's refusal uses_another_shared_account has its own words", () => {
  const id = mcpNotGivenMessageId("uses_another_shared_account");
  assert.equal(intlZh.formatMessage({ id }, { agent: "Rex" }), "Rex 已经在用另一个共享账号。");
  assert.equal(intlEn.formatMessage({ id }, { agent: "Rex" }), "Rex already uses another shared account.");
});

test("Agent › 应用 names the named shared account it uses by its label (#18281); none, or an older server, keeps 「点名给它的」", () => {
  assert.equal(mcpModelSharedUsesText({ kind: "shared", accountId: "ops", isDefault: false, label: "ops@acme.com" }, intlZh), "用共享账号（ops@acme.com）");
  assert.equal(mcpModelSharedUsesText({ kind: "shared", accountId: "ops", isDefault: false, label: "ops@acme.com" }, intlEn), "On the shared account (ops@acme.com)");
  assert.equal(mcpModelSharedUsesText({ kind: "shared", accountId: "ops", isDefault: false, label: null }, intlZh), "用共享账号（点名给它的）");
  assert.equal(mcpModelSharedUsesText({ kind: "shared", accountId: "ops", isDefault: false }, intlZh), "用共享账号（点名给它的）");
  // The default says so alone, label or not.
  assert.equal(mcpModelSharedUsesText({ kind: "shared", accountId: "team", isDefault: true, label: "team@acme.com" }, intlZh), "用共享账号");
});
