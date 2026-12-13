// #proj-raft-computer:#166: the launch layer restarting `raft proc` jobs take
// their daemon-set variables from: the agent's latest launch, copied.
import assert from "node:assert/strict";
import { __resetAgentLaunchEnvLayersForTest, agentLaunchEnvLayer, forgetAgentLaunchEnvLayer, noteAgentLaunchEnvLayer } from "./agentLaunchEnvLayer";

afterEach(() => __resetAgentLaunchEnvLayersForTest());

test("the latest launch wins, is a copy, and goes with the agent", () => {
  assert.equal(agentLaunchEnvLayer("a1"), null);
  const env = { ANTHROPIC_API_KEY: "old" };
  noteAgentLaunchEnvLayer("a1", env);
  env.ANTHROPIC_API_KEY = "mutated";
  assert.deepEqual(agentLaunchEnvLayer("a1"), { ANTHROPIC_API_KEY: "old" });
  noteAgentLaunchEnvLayer("a1", { ANTHROPIC_API_KEY: "new" });
  assert.deepEqual(agentLaunchEnvLayer("a1"), { ANTHROPIC_API_KEY: "new" });
  assert.equal(agentLaunchEnvLayer("a2"), null);
  forgetAgentLaunchEnvLayer("a1");
  assert.equal(agentLaunchEnvLayer("a1"), null);
});
