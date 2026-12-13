import assert from "node:assert/strict";
import { test } from "vitest";
import { refusedRouteHint } from "./requestRoutePattern";

const SERVER = "550e8400-e29b-41d4-a716-446655440000";
const OTHER = "6fa459ea-ee8a-4ca4-894e-db77e160355e";

test("refusedRouteHint names the sub-route behind a server id, ids as :id", () => {
  assert.equal(refusedRouteHint(`/api/servers/${SERVER}/machine-operations`), "/api/servers/:id/machine-operations");
  assert.equal(refusedRouteHint(`/api/servers/${SERVER}/machine-operations/${OTHER}`), "/api/servers/:id/machine-operations");
  assert.equal(refusedRouteHint(`/api/servers/${SERVER}/members/42/profile`), "/api/servers/:id/members");
  assert.equal(refusedRouteHint(`/api/messages/${OTHER}/reactions`), "/api/messages/:id/reactions");
  assert.equal(refusedRouteHint("/api/v2/channels/123"), "/api/v2/channels/:id");
});

test("refusedRouteHint keeps at most four segments and never the query or fragment", () => {
  assert.equal(refusedRouteHint("/api/a/b/c/d/e"), "/api/a/b/c");
  assert.equal(refusedRouteHint("/internal/agent-api/history/123"), "/internal/agent-api/history/:id");
  assert.equal(refusedRouteHint(`/api/servers/${SERVER}/settings?email=a%40b.com&token=secret`), "/api/servers/:id/settings");
  assert.equal(refusedRouteHint("/api/servers#frag"), "/api/servers");
  assert.equal(refusedRouteHint("/"), "/");
  assert.equal(refusedRouteHint(""), "/");
});

test("refusedRouteHint records any segment that is not a plain route word as :id", () => {
  assert.equal(refusedRouteHint("/api/users/someone@example.com/profile"), "/api/users/:id/profile");
  assert.equal(refusedRouteHint("/api/users/someone%40example.com"), "/api/users/:id");
  assert.equal(refusedRouteHint("/api/tokens/sk_live_abc123"), "/api/tokens/:id");
  assert.equal(refusedRouteHint("/api/blobs/deadbeef"), "/api/blobs/:id");
  assert.equal(refusedRouteHint(`/api/x/${"a".repeat(41)}`), "/api/x/:id");
  assert.equal(refusedRouteHint("/api/files/report.pdf"), "/api/files/:id");
});
