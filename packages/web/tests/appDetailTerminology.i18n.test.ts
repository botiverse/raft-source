import assert from "node:assert/strict";
import { en } from "../src/i18n/messages/en";
import { es } from "../src/i18n/messages/es";
import { ja } from "../src/i18n/messages/ja";
import { ko } from "../src/i18n/messages/ko";
import { ptBr } from "../src/i18n/messages/pt-br";
import { ru } from "../src/i18n/messages/ru";
import { zhCn } from "../src/i18n/messages/zh-cn";
import { zhTw } from "../src/i18n/messages/zh-tw";

// An installed App's detail never calls the account an App posts as a "bot"
// (raft-design terminology.md, "App (as a sender)": "App · @handle" or "Posts
// as @handle"; bot means too many things). zh says 账户 (帳戶), not 账号
// (raft-design i18n/zh/GLOSSARY.md, account). Every apps.detail.* string, in
// every catalog, but the accounts an MCP App signs in to its service with:
// those are 账号 (帳號), as its Accounts tab and the rest of its account UI
// (#wg-apps-ux:#21).
// Whole words only (a Spanish botón or a Russian разработчик is not a bot).
const BOT_WORD = /(?<!\p{L})bots?(?!\p{L})/iu;
const BOT: Record<string, RegExp> = {
  en: BOT_WORD,
  es: BOT_WORD,
  "pt-br": BOT_WORD,
  ja: /ボット/u,
  ko: /봇/u,
  ru: /(?<!\p{L})бот/iu,
  "zh-cn": /机器人|账号/u,
  "zh-tw": /機器人|帳號/u,
};

/** The strings about an MCP App's accounts with its service (not the App's own account in Raft). */
const MCP_ACCOUNT_IDS = new Set([
  "apps.detail.remove.descriptionAccounts",
  "apps.detail.remove.line.mcpAccounts",
  "apps.detail.remove.line.mcpSharedAccounts",
  "apps.detail.remove.line.mcpPersonalAccounts",
]);

const CATALOGS: ReadonlyArray<[string, Partial<Record<string, string>>]> = [
  ["en", en], ["es", es], ["ja", ja], ["ko", ko], ["pt-br", ptBr], ["ru", ru], ["zh-cn", zhCn], ["zh-tw", zhTw],
];

for (const [locale, catalog] of CATALOGS) {
  test(`${locale}: an App's detail names the account it posts as without "bot"`, () => {
    const entries = Object.entries(catalog).filter(([id]) => id.startsWith("apps.detail.") && !MCP_ACCOUNT_IDS.has(id));
    // Positive control: the scan reads the detail's strings, the Bot row's included.
    assert.ok(entries.length > 50, `expected the apps.detail.* catalog, got ${entries.length}`);
    assert.ok(catalog["apps.detail.inRaft.bot.title"]?.includes("{handle}"));
    const hits = entries.filter(([, text]) => BOT[locale]!.test(text ?? "") || (locale !== "en" && BOT_WORD.test(text ?? ""))).map(([id, text]) => `${id}: ${JSON.stringify(text)}`);
    assert.deepEqual(hits, []);
  });
}

test("en: the row says what the App posts as, and its account in Raft", () => {
  assert.equal(en["apps.detail.inRaft.bot.title"], "Posts as {handle}");
  assert.match(en["apps.detail.inRaft.bot.description"], /own account in Raft/u);
});

for (const [locale, catalog] of CATALOGS) {
  test(`${locale}: Messages and Files say where the App's account reads in one wording`, () => {
    assert.ok(catalog["apps.detail.privacy.messages.viaSender"]);
    assert.equal(catalog["apps.detail.privacy.files.viaSender"], catalog["apps.detail.privacy.messages.viaSender"]);
  });
}

test("zh: Remove's words are the design's and the glossary's: 移除 (移除), 用 Raft 登录 (使用 Raft 登入); an MCP App's accounts 账号 (帳號), as its Accounts tab", () => {
  assert.match(zhCn["apps.detail.remove.title"], /移除/u);
  assert.match(zhCn["apps.detail.remove.button"], /^移除 /u);
  assert.equal(zhCn["apps.detail.remove.confirm"], "移除");
  assert.match(zhCn["apps.detail.remove.line.signIns"], /用 Raft 登录/u);
  assert.match(zhCn["apps.detail.remove.line.mcpAccounts"], /账号/u);
  assert.doesNotMatch(zhCn["apps.detail.remove.line.mcpAccounts"], /账户/u);
  assert.match(zhCn["settings.mcpApp.section.accounts"], /账号/u);
  assert.match(zhTw["apps.detail.remove.line.signIns"] ?? "", /使用 Raft 登入/u);
  assert.match(zhTw["apps.detail.remove.line.mcpAccounts"] ?? "", /帳號/u);
  assert.doesNotMatch(zhTw["apps.detail.remove.line.mcpAccounts"] ?? "", /帳戶/u);
  assert.match(en["apps.detail.remove.button"], /^Remove /u);
});

test("zh: the Bot row takes the App's account out of the server (移出), not Remove {app}'s 移除 (App detail v6)", () => {
  assert.equal(zhCn["settings.connectedApps.appIdentity.remove"], "移出");
  assert.match(zhCn["settings.connectedApps.appIdentity.removeTitle"], /^移出 /u);
  assert.equal(zhTw["settings.connectedApps.appIdentity.remove"], "移出");
  assert.notEqual(zhCn["settings.connectedApps.appIdentity.remove"], zhCn["apps.detail.remove.confirm"]);
});

test("zh: an MCP App's account strings all say 账号 (帳號); the App's own account in Raft keeps 账户", () => {
  for (const id of [...MCP_ACCOUNT_IDS, "settings.mcpApp.accounts.connect", "settings.mcpApp.accounts.column.account", "message.appLink.connect.action"]) {
    assert.doesNotMatch(zhCn[id as keyof typeof zhCn] ?? "", /账户/u, id);
  }
  for (const id of MCP_ACCOUNT_IDS) assert.doesNotMatch(zhTw[id as keyof typeof zhTw] ?? "", /帳戶/u, id);
  assert.match(zhCn["apps.detail.inRaft.bot.description"], /账户/u);
});

// #proj-apps:#121 (Kirby's mock v2, AppFather's decision): the admins' MCP account is the team's,
// "Team account" / 团队账号 wherever it is named, never "shared account" / 共享账号 (key names keep
// `shared`). Other locales still carry their older translations until they are retranslated.
const MCP_TEAM_ACCOUNT_PREFIXES = ["settings.mcpApp.accounts.", "settings.mcpApp.accountPicker.", "agent.mcpApps.accounts.", "actionCard.mcp.accounts.", "settings.authorizedAccounts."];
function mcpTeamAccountIds(catalog: Partial<Record<string, string>>): string[] {
  return Object.keys(catalog).filter((id) => MCP_ACCOUNT_IDS.has(id) || MCP_TEAM_ACCOUNT_PREFIXES.some((prefix) => id.startsWith(prefix)));
}

test("en and zh-cn: an MCP App's team account is never called shared, and its new copy says 账号", () => {
  const enIds = mcpTeamAccountIds(en);
  // Positive control: the scan reads the Accounts section, the agent's drawer and the Connect card.
  assert.ok(enIds.includes("settings.mcpApp.accounts.sharedAccount") && enIds.includes("actionCard.mcp.accounts.newShared"));
  assert.deepEqual(enIds.filter((id) => /shared (account|one)/iu.test(en[id as keyof typeof en] ?? "")), []);
  assert.deepEqual(mcpTeamAccountIds(zhCn).filter((id) => /共享账/u.test(zhCn[id as keyof typeof zhCn] ?? "")), []);
  assert.equal(en["settings.mcpApp.accounts.sharedAccount"], "Team account");
  assert.equal(zhCn["settings.mcpApp.accounts.sharedAccount"], "团队账号");
  for (const id of Object.keys(zhCn).filter((key) => key.startsWith("settings.mcpApp.accounts."))) {
    assert.doesNotMatch(zhCn[id as keyof typeof zhCn] ?? "", /账户/u, id);
  }
});
