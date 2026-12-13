import { expect, it } from "vitest";
import { isReplicaHistoryRequest } from "./historyReplica";

it("permits only GET on one exact channel-history URL", () => {
  const url = "/api/messages/channel/abcde123-1234-1234-1234-123456789abc";
  expect(isReplicaHistoryRequest({ method: "GET", originalUrl: url + "?before=42" })).toBe(true);
  for (const originalUrl of [url + "/human-outline", "/api/messages/search", "/api/messages/sync", url + "/%2e%2e/search"]) {
    expect(isReplicaHistoryRequest({ method: "GET", originalUrl })).toBe(false);
  }
  expect(isReplicaHistoryRequest({ method: "HEAD", originalUrl: url })).toBe(false);
  expect(isReplicaHistoryRequest({ method: "POST", originalUrl: url })).toBe(false);
});
