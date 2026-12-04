import assert from "node:assert/strict";
import "./helpers/domSetup";
import { isRefusalCode } from "@botiverse/raft-shared";
import { newServerInputRefusal } from "../src/components/externalInvite/externalInviteAccept";

// connect-new-server's name and slug refusals land on their field, in both
// shapes: by the listed code (wg-ax task 66, the web first; the server sends it
// later), and from a Server that sends no code, by status as before.
const refused = (status: number, data: Record<string, unknown>) => Object.assign(new Error(String(status)), { response: { status, data } });

test("the listed server_slug_taken: the slug field", () => {
  assert.ok(isRefusalCode("server_slug_taken"));
  assert.deepEqual(newServerInputRefusal(refused(409, { error: "That slug is taken.", code: "server_slug_taken" }), "Acme", "acme-team"), { slug: "externalInvite.newServer.slugTaken" });
});

test("any other code for a name or slug is null: the caller shows the server's sentence (it checked the shared rules before sending)", () => {
  assert.equal(newServerInputRefusal(refused(400, { error: "Name must be 100 characters or fewer.", code: "server_name_invalid" }), "Acme", "acme-team"), null);
  assert.equal(newServerInputRefusal(refused(400, { error: "That slug is reserved.", code: "server_slug_invalid" }), "Acme", "acme-team"), null);
});

test("without a code (POST /api/servers today): by status and the shared rules, as before", () => {
  assert.deepEqual(newServerInputRefusal(refused(409, { error: "Server slug \"acme\" is already taken" }), "Acme", "acme-team"), { slug: "externalInvite.newServer.slugTaken" });
  assert.deepEqual(newServerInputRefusal(refused(400, { error: "Name and slug are required" }), "", "acme-team"), { name: "externalInvite.newServer.nameRequired" });
  assert.deepEqual(newServerInputRefusal(refused(400, { error: "bad" }), "Acme", "acme-team"), { slug: "externalInvite.newServer.slugPattern" });
});

test("not a field's refusal: another code, a kept server, another status", () => {
  assert.equal(newServerInputRefusal(refused(409, { error: "x y", code: "channel_archived" }), "Acme", "acme-team"), null);
  assert.equal(newServerInputRefusal(refused(409, { error: "x y", code: "server_slug_taken", serverId: "s1" }), "Acme", "acme-team"), null);
  assert.equal(newServerInputRefusal(refused(403, { error: "x y" }), "Acme", "acme-team"), null);
});
