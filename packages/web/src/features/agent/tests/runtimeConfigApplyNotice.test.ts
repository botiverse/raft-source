import assert from "node:assert/strict";
import { toast } from "@botiverse/raft-ui";
import type { IntlShape } from "react-intl";
import { vi } from "vitest";
import { en } from "../../../i18n/messages/en";
import { announceRuntimeConfigApply } from "../runtimeConfigApplyNotice";

const formatMessage = (({ id }: { id: keyof typeof en }, values?: Record<string, string>) => {
  let template: string = en[id];
  for (const [k, v] of Object.entries(values ?? {})) {
    template = template.replaceAll(`{${k}}`, v);
  }
  return template;
}) as unknown as IntlShape["formatMessage"];

afterEach(() => {
  vi.restoreAllMocks();
});

test("applied and restarted on an active agent show a single-line confirmation with no subtitle or restart button (#proj-runtime:#80, #101)", () => {
  for (const configApply of ["applied", "restarted"] as const) {
    const success = vi.spyOn(toast, "success").mockReturnValue("t1");
    announceRuntimeConfigApply({
      configApply,
      agentActive: true,
      agentName: "Otter",
      formatMessage,
    });
    assert.equal(success.mock.calls.length, 1);
    const [title, opts] = success.mock.calls[0]!;
    assert.equal(title, "Otter's settings applied");
    assert.equal(opts, undefined, `${configApply}: single-line toast with no subtitle or manual restart button`);
    success.mockRestore();
  }
});

test("when_idle (older Computer without agent:config-interrupt-v1 while busy) shows plain confirmation with no Switch now button (#proj-runtime:#80, #101)", () => {
  const success = vi.spyOn(toast, "success").mockReturnValue("t2");
  announceRuntimeConfigApply({
    configApply: "when_idle",
    agentActive: true,
    agentName: "Otter",
    newSession: true,
    formatMessage,
  });
  assert.equal(success.mock.calls.length, 1);
  const [title, opts] = success.mock.calls[0]!;
  assert.equal(title, "Otter's settings saved");
  assert.equal(opts?.description, en["agent.detail.runtimeConfigNewSessionWhenIdle"]);
  assert.equal(opts?.action, undefined, "no Switch now button");
  success.mockRestore();

  const successSameSession = vi.spyOn(toast, "success").mockReturnValue("t2b");
  announceRuntimeConfigApply({
    configApply: "when_idle",
    agentActive: true,
    agentName: "Otter",
    formatMessage,
  });
  assert.equal(successSameSession.mock.calls.length, 1);
  const [titleSameSession, optsSameSession] = successSameSession.mock.calls[0]!;
  assert.equal(titleSameSession, "Otter's settings saved");
  assert.equal(optsSameSession?.description, en["agent.detail.runtimeConfigAppliesWhenIdle"]);
  assert.equal(optsSameSession?.action, undefined, "no Switch now button");
});

test("saved or inactive agent shows single-line saved confirmation with no subtitle (#proj-runtime:#101)", () => {
  for (const [configApply, agentActive] of [
    ["saved", true],
    ["saved", false],
    ["applied", false],
    ["restarted", false],
  ] as const) {
    const success = vi.spyOn(toast, "success").mockReturnValue("t3");
    announceRuntimeConfigApply({
      configApply,
      agentActive,
      agentName: "Otter",
      formatMessage,
    });
    assert.equal(success.mock.calls.length, 1);
    const [title, opts] = success.mock.calls[0]!;
    assert.equal(title, "Otter's settings saved");
    assert.equal(opts, undefined, `${configApply} (active=${agentActive}): single-line saved toast`);
    success.mockRestore();
  }
});

test("undefined configApply (older server) shows no toast", () => {
  const success = vi.spyOn(toast, "success").mockReturnValue("t4");
  announceRuntimeConfigApply({
    configApply: undefined,
    agentActive: true,
    agentName: "Otter",
    formatMessage,
  });
  assert.equal(success.mock.calls.length, 0);
});
