import "../../../../tests/helpers/domSetup";

import assert from "node:assert/strict";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { RuntimeEnvVarsField } from "../../../components/agent/RuntimeConfigFields";
import type { EnvVarEntry } from "../../../components/agent/RuntimeConfigFields";
import type { RuntimeEnvVarsCopySource } from "../../../components/agent/runtimeEnvVarsCopyContext";

afterEach(() => {
  cleanup();
});

function Harness({
  initial = [],
  copySource,
}: {
  initial?: EnvVarEntry[];
  copySource: RuntimeEnvVarsCopySource | null;
}) {
  const [entries, setEntries] = useState<EnvVarEntry[]>(initial);
  return (
    <TestIntlProvider locale="en">
      <RuntimeEnvVarsField
        label="Environment Variables"
        entries={entries}
        onChange={setEntries}
        copySource={copySource}
      />
    </TestIntlProvider>
  );
}

const SAMPLE_SOURCE: RuntimeEnvVarsCopySource = {
  computerName: "Mia's MacBook Pro",
  resetKey: "machine-1:codex",
  candidates: [
    {
      agentId: "atlas",
      name: "Atlas",
      avatarUrl: null,
      entries: [
        { key: "HTTP_PROXY", value: "http://proxy.corp.internal:8080" },
        { key: "HTTPS_PROXY", value: "http://proxy.corp.internal:8080" },
        { key: "CODEX_HOME", value: "/Users/mia/.codex-work" },
      ],
    },
    {
      agentId: "juniper",
      name: "Juniper",
      avatarUrl: null,
      entries: [
        { key: "LOG_LEVEL", value: "info" },
        { key: "NO_PROXY", value: "localhost,127.0.0.1" },
      ],
    },
  ],
};

test("hides the Copy from an agent button when there are no candidates", () => {
  render(
    <Harness
      copySource={{ computerName: "Mia's MacBook Pro", resetKey: "machine-1:codex", candidates: [] }}
    />,
  );
  assert.ok(screen.queryByTestId("env-vars-copy-from-agent") === null, "copy button is not rendered when empty");
  assert.ok(screen.getByRole("button", { name: "Add variable" }));
});

test("copies entries from a selected agent without overwriting existing keys and reports status", () => {
  const { rerender } = render(
    <Harness
      initial={[{ key: "LOG_LEVEL", value: "debug" }]}
      copySource={SAMPLE_SOURCE}
    />,
  );

  const trigger = screen.getByTestId("env-vars-copy-from-agent");
  assert.equal(trigger.textContent?.trim(), "Copy from an agent");
  fireEvent.click(trigger);

  const menu = screen.getByTestId("env-vars-copy-menu");
  assert.match(menu.textContent ?? "", /Agents on Mia's MacBook Pro/);
  assert.match(menu.textContent ?? "", /3 variables: HTTP_PROXY, HTTPS_PROXY, CODEX_HOME/);

  fireEvent.click(screen.getByTestId("env-vars-copy-agent-atlas"));
  const statusAfterAtlas = screen.getByTestId("env-vars-copy-status");
  assert.equal(statusAfterAtlas.getAttribute("role"), "status");
  assert.equal(statusAfterAtlas.textContent, "Copied 3 from Atlas.");

  // All 4 rows exist (LOG_LEVEL + 3 copied from Atlas).
  const values = screen.getAllByRole("textbox").map((el) => (el as HTMLInputElement).value);
  assert.deepEqual(values, [
    "LOG_LEVEL", "debug",
    "HTTP_PROXY", "http://proxy.corp.internal:8080",
    "HTTPS_PROXY", "http://proxy.corp.internal:8080",
    "CODEX_HOME", "/Users/mia/.codex-work",
  ]);

  // Copying from Juniper keeps LOG_LEVEL=debug and appends NO_PROXY.
  fireEvent.click(screen.getByTestId("env-vars-copy-from-agent"));
  fireEvent.click(screen.getByTestId("env-vars-copy-agent-juniper"));
  assert.equal(screen.getByTestId("env-vars-copy-status").textContent, "Copied 1 from Juniper. Kept your LOG_LEVEL.");

  const valuesAfterJuniper = screen.getAllByRole("textbox").map((el) => (el as HTMLInputElement).value);
  assert.equal(valuesAfterJuniper[1], "debug", "existing LOG_LEVEL value was not overwritten");
  assert.ok(valuesAfterJuniper.includes("NO_PROXY"));

  // Copying from Atlas again adds nothing new and names the kept keys.
  fireEvent.click(screen.getByTestId("env-vars-copy-from-agent"));
  fireEvent.click(screen.getByTestId("env-vars-copy-agent-atlas"));
  assert.equal(
    screen.getByTestId("env-vars-copy-status").textContent,
    "Nothing new to copy from Atlas. Kept your HTTP_PROXY, HTTPS_PROXY, CODEX_HOME.",
  );

  // Switching Computer / runtime clears the status line and stays cleared on round-trip.
  rerender(
    <Harness
      initial={[{ key: "LOG_LEVEL", value: "debug" }]}
      copySource={{ ...SAMPLE_SOURCE, resetKey: "machine-2:codex" }}
    />,
  );
  assert.ok(screen.queryByTestId("env-vars-copy-status") === null, "status line clears when Computer or runtime changes");
  rerender(
    <Harness
      initial={[{ key: "LOG_LEVEL", value: "debug" }]}
      copySource={SAMPLE_SOURCE}
    />,
  );
  assert.ok(screen.queryByTestId("env-vars-copy-status") === null, "status line does not resurrect after round-trip");
});

test("uses a searchable list when more than 8 candidates are available", () => {
  const manyCandidates = Array.from({ length: 9 }, (_, index) => ({
    agentId: `agent-${index + 1}`,
    name: index === 8 ? "Zephyr" : `Worker ${index + 1}`,
    avatarUrl: null,
    entries: [{ key: index === 8 ? "ZEPHYR_FLAG" : `VAR_${index + 1}`, value: "1" }],
  }));

  render(
    <Harness
      copySource={{
        computerName: "Build Box",
        resetKey: "machine-many:codex",
        candidates: manyCandidates,
      }}
    />,
  );

  const trigger = screen.getByTestId("env-vars-copy-from-agent");
  assert.equal(trigger.textContent?.trim(), "Copy from an agent");
  fireEvent.click(trigger);

  const search = screen.getByTestId("env-vars-copy-search");
  fireEvent.change(search, { target: { value: "does-not-exist" } });
  assert.match(screen.getByTestId("env-vars-copy-menu").textContent ?? "", /No matching agents/);

  // Searching by variable name also matches the candidate.
  fireEvent.change(search, { target: { value: "ZEPHYR_FLAG" } });
  fireEvent.click(screen.getByTestId("env-vars-copy-agent-agent-9"));

  assert.equal(screen.getByTestId("env-vars-copy-status").textContent, "Copied 1 from Zephyr.");
  const values = screen.getAllByRole("textbox").map((el) => (el as HTMLInputElement).value);
  assert.deepEqual(values, ["ZEPHYR_FLAG", "1"]);
});
