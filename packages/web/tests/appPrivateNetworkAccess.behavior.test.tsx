// Private network access (#proj-apps:#169): an owner or admin lets one of this
// Server's own Apps be reached at its exact manifest origin where the name
// resolves to private addresses. The screen is the safeguard here: before
// allowing, the person reads that agents on the server's self-hosted Computers
// whose Owner is an owner or admin will reach that address, and a grant that no longer applies is shown
// as not in force so it can be removed (Warden). Covers:
// - the App section's states (off, allowed, not in force, cannot have one);
// - Allow: the dialog's sentence, the PUT body exactly `{ origin, addressRanges }`,
//   a 409 (the manifest moved) read again and shown, a 400 under the field;
// - Remove (DELETE);
// - the Computer page's list of grants in force, whether they reach that Computer, and nothing when there are none.
import assert from "node:assert/strict";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import api from "../src/api/client";
import { AppPrivateNetworkSection } from "../src/features/apps/AppPrivateNetworkSection";
import { useAppPrivateNetworkAccess } from "../src/features/apps/useAppPrivateNetworkAccess";
import { MachinePrivateNetworkSection } from "../src/features/computer/MachinePrivateNetworkSection";
import SecondFactorStepUpHost from "../src/components/settings/SecondFactorStepUpHost";
import { resetSecondFactorStepUpForTests } from "../src/components/settings/secondFactorStepUp";
import type { Machine } from "../src/store/machineStore";
import { renderWithIntl, TestIntlProvider } from "./helpers/intl";

const originalApi = { get: api.get, put: api.put, delete: api.delete };

afterEach(() => {
  resetSecondFactorStepUpForTests();
  cleanup();
  api.get = originalApi.get;
  api.put = originalApi.put;
  api.delete = originalApi.delete;
});

const ORIGIN = "https://taskboard.tail1234.ts.net";
const MOVED = "https://board.tail1234.ts.net";
const CONSEQUENCE = `Agents on this server's self-hosted Computers will be able to reach ${ORIGIN} at any address in these ranges, if the Computer's Owner is an owner or admin of this server. Cloud agents won't.`;

function access(fields: Record<string, unknown> = {}) {
  return {
    app: { id: "app-1", clientKey: "taskboard", name: "Taskboard", appType: "server_local" },
    ineligibleReason: null,
    manifestUrl: `${ORIGIN}/.well-known/raft-agent-manifest.json`,
    manifestOrigin: ORIGIN,
    grant: null,
    ...fields,
  };
}

const GRANT = { origin: ORIGIN, addressRanges: ["100.64.0.0/10"], inForce: true, updatedAt: "2026-12-01T10:00:00.000Z", updatedBy: { id: "u-1", name: "Ada" } };

/** GET answers `reads` in turn (the last one again after that); records each path. */
function mockReads(...reads: unknown[]) {
  const paths: string[] = [];
  let n = 0;
  api.get = (async (path: string) => { paths.push(path); return { data: reads[Math.min(n++, reads.length - 1)] }; }) as unknown as typeof api.get;
  return paths;
}

function Section() {
  const privateNetwork = useAppPrivateNetworkAccess("app-1");
  return privateNetwork.view ? <AppPrivateNetworkSection view={privateNetwork.view} onAllow={privateNetwork.allow} onRemove={privateNetwork.remove} /> : null;
}

const sectionState = () => document.querySelector("[data-private-network]")?.getAttribute("data-private-network");

test("off: the App's address exactly, and Allow private address; the dialog says which Computers' agents will reach it, and sends exactly { origin, addressRanges }", async () => {
  const paths = mockReads(access());
  const puts: Array<{ path: string; body: unknown }> = [];
  api.put = (async (path: string, body?: unknown) => {
    puts.push({ path, body });
    return { data: access({ grant: GRANT }) };
  }) as unknown as typeof api.put;
  renderWithIntl(<Section />);
  await waitFor(() => assert.equal(sectionState(), "off"));
  assert.equal(paths[0], "/integrations/clients/app-1/private-network-access");
  assert.ok(screen.getByText(ORIGIN));

  fireEvent.click(screen.getByRole("button", { name: "Allow private address" }));
  assert.equal(screen.getByTestId("private-network-consequence").textContent, CONSEQUENCE);
  // Nothing typed: said under the field, nothing sent.
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));
  assert.equal((await screen.findByTestId("private-network-ranges-error")).textContent, "Enter at least one address range.");
  fireEvent.change(screen.getByTestId("private-network-ranges"), { target: { value: "100.64.0.0/10\n\n fd7a:115c:a1e0::/48 \n" } });
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));
  await waitFor(() => assert.equal(sectionState(), "allowed"));
  assert.deepEqual(puts, [{
    path: "/integrations/clients/app-1/private-network-access",
    body: { origin: ORIGIN, addressRanges: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"] },
  }]);
  assert.ok(screen.queryByTestId("private-network-allow-confirm") === null, "the dialog closed");
});

test("with two-step verification on, Verify it's you opens over the Allow dialog that waits for it (layer 1, mounted after it)", async () => {
  mockReads(access());
  // The server asks for the second step; the dialog must not end up under the Allow dialog, whose
  // Cancel and close are disabled while it waits (jsdom paints nothing: the layer and order are checked).
  api.put = (async () => {
    throw Object.assign(new Error("Request failed with status code 403"), {
      response: { status: 403, data: { error: "Verify it's you first.", code: "second_factor_step_up_required", methods: ["totp"] } },
    });
  }) as unknown as typeof api.put;
  renderWithIntl(<><Section /><SecondFactorStepUpHost /></>);
  await waitFor(() => assert.equal(sectionState(), "off"));
  fireEvent.click(screen.getByRole("button", { name: "Allow private address" }));
  fireEvent.change(screen.getByTestId("private-network-ranges"), { target: { value: "100.64.0.0/10" } });
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));

  const stepUp = await screen.findByTestId("second-factor-step-up-dialog");
  const stepUpPortal = stepUp.closest('[data-layer="1"]');
  assert.ok(stepUpPortal, "the step-up dialog is at layer 1");
  assert.match(stepUpPortal.className, /\bz-dialog-layer\b/);
  const allowPortal = screen.getByTestId("private-network-allow-confirm").closest('[data-layer="1"]');
  assert.ok(allowPortal && allowPortal !== stepUpPortal);
  assert.ok(allowPortal.compareDocumentPosition(stepUpPortal) & Node.DOCUMENT_POSITION_FOLLOWING, "mounted after the Allow dialog, so it paints above it");
});

test("a 409 (the manifest moved meanwhile): read again, the dialog stays on the new address with a warning, and the next allow sends that one", async () => {
  mockReads(access(), access({ manifestOrigin: MOVED, manifestUrl: `${MOVED}/manifest.json` }));
  const bodies: unknown[] = [];
  let calls = 0;
  api.put = (async (_path: string, body?: unknown) => {
    bodies.push(body);
    calls += 1;
    if (calls === 1) throw { response: { status: 409, data: { code: "PRIVATE_NETWORK_ORIGIN_CHANGED", error: `The App's manifest is at ${MOVED} now, not the origin you sent; check it before allowing it.` } } };
    return { data: access({ manifestOrigin: MOVED, grant: { ...GRANT, origin: MOVED } }) };
  }) as unknown as typeof api.put;
  renderWithIntl(<Section />);
  fireEvent.click(await screen.findByRole("button", { name: "Allow private address" }));
  fireEvent.change(screen.getByTestId("private-network-ranges"), { target: { value: "100.64.0.0/10" } });
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));
  await waitFor(() => assert.ok(document.querySelector("[data-private-network-changed-meanwhile]"), "the changed-meanwhile warning"));
  assert.equal(document.querySelector("[data-private-network-dialog-origin]")?.textContent, MOVED);
  assert.match(screen.getByTestId("private-network-consequence").textContent ?? "", new RegExp(`reach ${MOVED} at`));
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));
  await waitFor(() => assert.equal(sectionState(), "allowed"));
  assert.deepEqual(bodies, [
    { origin: ORIGIN, addressRanges: ["100.64.0.0/10"] },
    { origin: MOVED, addressRanges: ["100.64.0.0/10"] },
  ]);
});

test("a range the server refuses (400): its sentence under the field, the dialog open; a shape slip is said before anything is sent", async () => {
  mockReads(access());
  const bodies: unknown[] = [];
  const refusal = "8.8.8.0/24 is not inside private-use space; a range must lie within 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fc00::/7.";
  api.put = (async (_path: string, body?: unknown) => {
    bodies.push(body);
    throw { response: { status: 400, data: { code: "PRIVATE_NETWORK_INVALID_RANGE", error: refusal } } };
  }) as unknown as typeof api.put;
  renderWithIntl(<Section />);
  fireEvent.click(await screen.findByRole("button", { name: "Allow private address" }));
  fireEvent.change(screen.getByTestId("private-network-ranges"), { target: { value: "tailnet" } });
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));
  assert.equal((await screen.findByTestId("private-network-ranges-error")).textContent, "tailnet is not an address range. Write it as address/prefix, such as 100.64.0.0/10.");
  assert.deepEqual(bodies, []);
  fireEvent.change(screen.getByTestId("private-network-ranges"), { target: { value: "8.8.8.0/24" } });
  fireEvent.click(screen.getByTestId("private-network-allow-confirm"));
  await waitFor(() => assert.equal(screen.getByTestId("private-network-ranges-error").textContent, refusal));
  assert.ok(screen.getByTestId("private-network-allow-confirm"), "still open");
  assert.equal(bodies.length, 1);
});

test("allowed: the ranges and who allowed it; Change opens the dialog with them; Remove deletes it after a confirmation", async () => {
  mockReads(access({ grant: GRANT }));
  const deletes: string[] = [];
  api.delete = (async (path: string) => { deletes.push(path); return { data: access() }; }) as unknown as typeof api.delete;
  renderWithIntl(<Section />);
  await waitFor(() => assert.equal(sectionState(), "allowed"));
  assert.ok(screen.getByText("100.64.0.0/10"));
  assert.match(document.querySelector("[data-private-network-by]")?.textContent ?? "", /^Allowed by Ada on /);

  fireEvent.click(screen.getByRole("button", { name: "Change" }));
  assert.equal((screen.getByTestId("private-network-ranges") as HTMLTextAreaElement).value, "100.64.0.0/10");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  fireEvent.click(await screen.findByTestId("private-network-remove-confirm"));
  await waitFor(() => assert.equal(sectionState(), "off"));
  assert.deepEqual(deletes, ["/integrations/clients/app-1/private-network-access"]);
});

test("not in force: why, in a warning over it, with Remove; Allow new address only where the App can have one at its new origin", async () => {
  mockReads(access({ manifestOrigin: MOVED, grant: { ...GRANT, inForce: false } }));
  renderWithIntl(<Section />);
  await waitFor(() => assert.equal(sectionState(), "not_in_force"));
  assert.equal(
    document.querySelector("[data-private-network-stale]")?.textContent?.includes(`This App's manifest moved to ${MOVED}, so agents don't get this access.`),
    true,
  );
  assert.ok(screen.getByRole("button", { name: "Remove" }));
  assert.ok(screen.getByRole("button", { name: "Allow new address" }));
  cleanup();

  mockReads(access({ ineligibleReason: "not_server_private", grant: { ...GRANT, inForce: false } }));
  renderWithIntl(<Section />);
  await waitFor(() => assert.equal(sectionState(), "not_in_force"));
  assert.ok(screen.getByText(/This App is shared or published now/));
  assert.ok(screen.getByRole("button", { name: "Remove" }));
  assert.ok(screen.queryByRole("button", { name: "Allow new address" }) === null, "no Allow new address");
});

test("an App that cannot have one: one line why, no controls; no answer (not an owner or admin): no section", async () => {
  mockReads(access({ ineligibleReason: "disabled" }));
  renderWithIntl(<Section />);
  await waitFor(() => assert.equal(sectionState(), "ineligible"));
  assert.ok(screen.getByText("This App is turned off. Turn it on to allow a private address."));
  assert.equal(screen.queryAllByRole("button").length, 0);
  cleanup();

  api.get = (async () => { throw { response: { status: 404, data: {} } }; }) as unknown as typeof api.get;
  renderWithIntl(<Section />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(document.querySelector("[data-testid='connected-app-editor-section-private-network']") === null, "no section");
});

const COMPUTER = { id: "m-1", name: "Office Mac", isComputer: true } as Machine;

test("the Computer page: the grants in force on this server, with the sentence whether this Computer's agents may reach them, read again when its Owner changes; nothing when there are none or for a raw daemon", async () => {
  const grants = [{ app: { id: "app-1", clientKey: "taskboard", name: "Taskboard" }, origin: ORIGIN, addressRanges: ["100.64.0.0/10", "fd7a:115c:a1e0::/48"], updatedAt: GRANT.updatedAt, updatedBy: { id: "u-1", name: "Ada" } }];
  const asked: unknown[] = [];
  // The server's answer follows the Owner: none (Public) first, then an owner or admin.
  api.get = (async (path: string, config?: unknown) => { asked.push([path, config]); return { data: { grants, appliesToComputer: asked.length > 1 } }; }) as unknown as typeof api.get;
  const { rerender } = renderWithIntl(<MachinePrivateNetworkSection machine={{ ...COMPUTER, ownerUserId: null }} serverId="s-1" />);
  assert.ok(await screen.findByText("Agents on this Computer can't reach these Apps at private addresses. That needs an Owner, set on this page, who is an owner or admin of this server."));
  rerender(<TestIntlProvider><MachinePrivateNetworkSection machine={{ ...COMPUTER, ownerUserId: "u-1" }} serverId="s-1" /></TestIntlProvider>);
  assert.ok(await screen.findByText("Agents on this Computer can reach these Apps at private addresses, because its Owner is an owner or admin of this server."));
  const row = await screen.findByTestId("computer-private-network-grant");
  assert.deepEqual(asked, Array(2).fill(["/integrations/private-network-grants", { params: { machineId: "m-1" } }]));
  assert.match(row.textContent ?? "", /Taskboard/);
  assert.match(row.textContent ?? "", new RegExp(ORIGIN.replace(/\./g, "\\.")));
  assert.match(row.textContent ?? "", /100\.64\.0\.0\/10, fd7a:115c:a1e0::\/48/);
  assert.match(row.textContent ?? "", /Allowed by Ada on /);
  cleanup();

  mockReads({ grants: [], appliesToComputer: true });
  renderWithIntl(<MachinePrivateNetworkSection machine={COMPUTER} serverId="s-1" />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(screen.queryByTestId("computer-private-network") === null, "no section");
  cleanup();

  const daemonPaths = mockReads({ appliesToComputer: true, grants: [{ app: { id: "app-1", clientKey: null, name: "Taskboard" }, origin: ORIGIN, addressRanges: ["100.64.0.0/10"], updatedAt: GRANT.updatedAt, updatedBy: null }] });
  renderWithIntl(<MachinePrivateNetworkSection machine={{ ...COMPUTER, isComputer: false }} serverId="s-1" />);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(screen.queryByTestId("computer-private-network") === null, "no section");
  assert.deepEqual(daemonPaths, [], "a raw daemon's page reads nothing");
});
