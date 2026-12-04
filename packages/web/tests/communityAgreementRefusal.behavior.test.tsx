import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { TestIntlProvider } from "./helpers/intl";
import CommunityAgreementDialog from "../src/components/server/CommunityAgreementDialog";
import { useJoinCommunityFlow } from "../src/hooks/useJoinCommunityFlow";
import { useServerStore } from "../src/store/serverStore";

// Agree & continue refused because the agreement changed, in both shapes
// (#wg-ax:#13 P3 slice B1): today's `{ error: "agreement_changed" }` and
// refuse()'s code with a sentence. Any other refusal is the generic failure.

const AGREEMENT = { id: "agreement-1", title: "House rules", bodyMarkdown: "Be kind.", version: 2 };
const UPDATED = "The agreement was updated. Open the join action again to review the latest version.";
const FAILED = "Failed to join community server";

afterEach(cleanup);

async function agreeRefusedWith(data: Record<string, unknown>) {
  const refusal = Object.assign(new Error("Request failed with status code 409"), { response: { status: 409, data } });
  render(
    <TestIntlProvider locale="en">
      <CommunityAgreementDialog agreement={AGREEMENT} onClose={() => undefined} onAgree={async () => { throw refusal; }} />
    </TestIntlProvider>,
  );
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Agree & continue" })); });
}

test("old shape: error is agreement_changed", async () => {
  await agreeRefusedWith({ error: "agreement_changed", agreement: AGREEMENT });
  await waitFor(() => assert.ok(screen.getByText(UPDATED)));
});

test("new shape: code agreement_changed with a sentence in error", async () => {
  await agreeRefusedWith({ code: "agreement_changed", errorCode: "agreement_changed", error: "This server's agreement changed.", agreement: AGREEMENT });
  await waitFor(() => assert.ok(screen.getByText(UPDATED)));
});

test("another refusal: the generic failure", async () => {
  await agreeRefusedWith({ code: "community_server_unavailable", error: "Community server is not available" });
  await waitFor(() => assert.ok(screen.getByText(FAILED)));
});

// Joining a community server refused until the agreement is accepted: the
// agreement step opens in both shapes.

const originalJoin = useServerStore.getState().joinCommunityServer;
afterEach(() => useServerStore.setState({ joinCommunityServer: originalJoin }));

async function joinRefusedWith(data: Record<string, unknown>) {
  useServerStore.setState({
    joinCommunityServer: (async () => {
      throw Object.assign(new Error("Request failed with status code 409"), { response: { status: 409, data } });
    }) as never,
  });
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter><TestIntlProvider locale="en">{children}</TestIntlProvider></MemoryRouter>;
  const { result } = renderHook(() => useJoinCommunityFlow(), { wrapper });
  let outcome: Awaited<ReturnType<typeof result.current.joinCommunity>> | undefined;
  await act(async () => { outcome = await result.current.joinCommunity("raft" as never); });
  return outcome?.status;
}

test("join: today's error agreement_required opens the agreement step", async () => {
  assert.equal(await joinRefusedWith({ error: "agreement_required", agreement: AGREEMENT }), "agreement_required");
});

test("join: refuse()'s code agreement_required with a sentence opens the agreement step", async () => {
  assert.equal(await joinRefusedWith({ code: "agreement_required", errorCode: "agreement_required", error: "Accept this server's agreement to join it.", agreement: AGREEMENT }), "agreement_required");
});

test("join: another refusal is an error", async () => {
  assert.equal(await joinRefusedWith({ code: "already_member", error: "You are already a member of this server" }), "error");
});
