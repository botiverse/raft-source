import { describe, expect, test } from "vitest";

import {
  APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS,
  AGENT_INBOX_OBJECT_REF_PATTERN,
  appAccessAgentNoticeSchema,
  appAccessNoticeAppName,
  appAccessNoticeObjectRef,
  formatAppAccessNoticeSummary,
  type AppAccessAgentNotice,
} from "./index";

const APP_ID = "3f2a1c9e-1111-4222-8333-444444444444";

const notice = (over: Partial<AppAccessAgentNotice> = {}): AppAccessAgentNotice => ({
  change: "request_approved",
  integration: { id: APP_ID, key: "vault", name: "Vault" },
  server: { slug: "raft" },
  by: "your_owner",
  at: "2026-11-25T08:50:31.000Z",
  ...over,
});

describe("App access notice summary (Sage's text)", () => {
  test("approved, by the agent's own owner", () => {
    expect(formatAppAccessNoticeSummary(notice())).toBe(
      "Vault on /raft: your access request was approved by your owner at 2026-11-25 08:50Z. You can use it now; check with: raft integration list",
    );
  });

  test("denied, by someone else", () => {
    expect(formatAppAccessNoticeSummary(notice({ change: "request_denied", by: "owner_or_admin" }))).toBe(
      "Vault on /raft: your access request was denied by an owner/admin at 2026-11-25 08:50Z. You have no access to it. If you still need it, ask your owner or an admin in a message, saying what you need it for.",
    );
  });

  test("more access denied: the access the agent had stays; the scopes it asked for named when known", () => {
    expect(formatAppAccessNoticeSummary(notice({ change: "more_access_denied", by: "owner_or_admin" }))).toBe(
      "Vault on /raft: your request for more access was denied by an owner/admin at 2026-11-25 08:50Z. The access you already had is unchanged. If you still need more, ask your owner or an admin in a message, saying what you need it for.",
    );
    expect(formatAppAccessNoticeSummary(notice({ change: "more_access_denied", by: "owner_or_admin", scopes: ["vault:write"] }))).toBe(
      "Vault on /raft: your request for the vault:write scope was denied by an owner/admin at 2026-11-25 08:50Z. The access you already had is unchanged. If you still need more, ask your owner or an admin in a message, saying what you need it for.",
    );
    expect(formatAppAccessNoticeSummary(notice({ change: "more_access_denied", scopes: ["a:read", "a:write", "a:admin"] })))
      .toMatch(/^Vault on \/raft: your request for the a:read, a:write and a:admin scopes was denied by your owner at /);
    expect(formatAppAccessNoticeSummary(notice({ change: "more_access_denied", scopes: ["1", "2", "3", "4", "5", "6"] })))
      .toMatch(/your request for more access was denied/);
  });

  test("turned off, by someone else and by the owner", () => {
    expect(formatAppAccessNoticeSummary(notice({ change: "turned_off", by: "owner_or_admin" }))).toBe(
      "Vault on /raft: an owner/admin turned off your access at 2026-11-25 08:50Z. Calls to it now fail. If you still need it, ask your owner or an admin in a message, saying what you need it for.",
    );
    expect(formatAppAccessNoticeSummary(notice({ change: "turned_off" }))).toMatch(/^Vault on \/raft: your owner turned off your access at /);
  });
});

test("the object ref is the App's key, or its id when the key can't be an inbox ref", () => {
  expect(appAccessNoticeObjectRef({ id: APP_ID, key: "vault" })).toBe("app/vault");
  expect(appAccessNoticeObjectRef({ id: APP_ID, key: "ends-with-" })).toBe(`app/${APP_ID}`);
  expect(AGENT_INBOX_OBJECT_REF_PATTERN.test(appAccessNoticeObjectRef({ id: APP_ID, key: "vault" }))).toBe(true);
});

test("the App's name is one line and bounded", () => {
  expect(appAccessNoticeAppName("Vault\nBeta")).toBe("Vault Beta");
  const long = appAccessNoticeAppName("x".repeat(200));
  expect(Array.from(long).length).toBe(APP_ACCESS_NOTICE_APP_NAME_MAX_CHARS);
  expect(long.endsWith("…")).toBe(true);
});

test("the schema carries no person, and refuses an unknown change", () => {
  expect(appAccessAgentNoticeSchema.safeParse(notice()).success).toBe(true);
  expect(appAccessAgentNoticeSchema.safeParse({ ...notice(), change: "uninstalled" }).success).toBe(false);
  expect(appAccessAgentNoticeSchema.safeParse({ ...notice(), by: "user-1" }).success).toBe(false);
});
