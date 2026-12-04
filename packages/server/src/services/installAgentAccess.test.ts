import assert from "node:assert/strict";
import { installationAgentAccessMode } from "./installAgentAccess";

const installId = "11111111-1111-4111-8111-111111111111";

test("a third-party installation's range: anything but exactly all is selected", () => {
  assert.equal(installationAgentAccessMode({ appType: "third_party_global", installId, agentAccess: "all" }), "all");
  assert.equal(installationAgentAccessMode({ appType: "third_party_global", installId, agentAccess: "selected" }), "selected");
  for (const unknown of ["future_mode", "", null, undefined]) {
    assert.equal(installationAgentAccessMode({ appType: "third_party_global", installId, agentAccess: unknown }), "selected", String(unknown));
  }
});

test("no range without a third-party installation: a server_local App keeps its vouch rule", () => {
  assert.equal(installationAgentAccessMode({ appType: "server_local", installId, agentAccess: "selected" }), null);
  assert.equal(installationAgentAccessMode({ appType: "third_party_global", installId: null, agentAccess: "selected" }), null);
});
