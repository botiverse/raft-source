import assert from "node:assert/strict";
import { useState } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useIntl } from "react-intl";
import { renderWithIntl } from "./helpers/intl";
import { AppProfileFields } from "../src/features/apps/AppProfileFields";
import {
  appProfileChanges,
  appProfileDraft,
  appProfileErrors,
  appProfilePayload,
  hasAppProfileErrors,
} from "../src/features/apps/appProfileDraft";
import type { AppProfileDraft } from "../src/features/apps/appProfileDraft";
import { getProfileLinkLabel } from "../src/features/apps/connected-apps/getDomainFromUrl";

// The App editor's profile fields (privacy policy, support, example requests):
// the shared rules checked as typed, each message under the field to change,
// and what the editor sends. The detail page's side is in
// appDetailV6.behavior.test.tsx (shown, hidden when empty, members alike).

afterEach(cleanup);

let lastDraft: AppProfileDraft | null = null;

function Editor({ initial }: { initial: AppProfileDraft }) {
  const { formatMessage } = useIntl();
  const [draft, setDraft] = useState(initial);
  lastDraft = draft;
  const errors = appProfileErrors(draft, formatMessage);
  return (
    <>
      <AppProfileFields draft={draft} errors={errors} onChange={setDraft} />
      <output data-testid="blocked">{hasAppProfileErrors(errors) ? "blocked" : "ok"}</output>
    </>
  );
}

test("an App's stored profile fills the form: its examples, then empty boxes up to three", () => {
  renderWithIntl(<Editor initial={appProfileDraft({ privacyPolicyUrl: "https://hands.build/privacy", supportUrl: null, examples: ["Open a PR"] })} />);
  assert.equal((screen.getByTestId("app-editor-privacy-policy-url") as HTMLInputElement).value, "https://hands.build/privacy");
  assert.equal((screen.getByTestId("app-editor-support-url") as HTMLInputElement).value, "");
  assert.deepEqual(screen.getAllByTestId("app-editor-example").map((input) => (input as HTMLInputElement).value), ["Open a PR", "", ""]);
  assert.ok(screen.getByRole("textbox", { name: "Example request 3" }));
  assert.equal(screen.getByTestId("blocked").textContent, "ok");
});

test("each field says what to change under it, and the save waits until it is fixed", () => {
  renderWithIntl(<Editor initial={appProfileDraft(null)} />);
  fireEvent.change(screen.getByTestId("app-editor-privacy-policy-url"), { target: { value: "http://hands.build/privacy" } });
  assert.ok(screen.getByText("Enter a full https:// address, like https://example.com/privacy."));
  assert.equal(screen.getByTestId("app-editor-privacy-policy-url").getAttribute("aria-invalid"), "true");
  assert.equal(screen.getByTestId("blocked").textContent, "blocked");
  fireEvent.change(screen.getByTestId("app-editor-privacy-policy-url"), { target: { value: "https://hands.build/privacy" } });
  assert.ok(screen.queryByText("Enter a full https:// address, like https://example.com/privacy.") === null, "absent");

  fireEvent.change(screen.getByTestId("app-editor-support-url"), { target: { value: "ftp://hands.build" } });
  assert.ok(screen.getByText("Enter a full https:// address or one email address, like https://example.com/help or help@example.com."));
  fireEvent.change(screen.getByTestId("app-editor-support-url"), { target: { value: "help@hands.build" } });
  assert.equal(screen.getByTestId("blocked").textContent, "ok");

  const [, second] = screen.getAllByTestId("app-editor-example");
  fireEvent.change(second!, { target: { value: "x".repeat(81) } });
  assert.ok(screen.getByText("Shorten each example to 80 characters or fewer."));
  assert.equal(second!.getAttribute("aria-invalid"), "true");
  assert.equal(screen.getByTestId("blocked").textContent, "blocked");
  fireEvent.change(second!, { target: { value: "\u200B" } });
  assert.ok(screen.getByText("Write the request, or leave the box empty."));
  fireEvent.change(second!, { target: { value: "Summarize yesterday’s reviews" } });
  assert.equal(screen.getByTestId("blocked").textContent, "ok");

  // What the editor sends: trimmed, empty boxes left out, an email as its mailto: is the server's to make.
  assert.deepEqual(appProfilePayload(lastDraft!), {
    privacyPolicyUrl: "https://hands.build/privacy",
    supportUrl: "help@hands.build",
    examples: ["Summarize yesterday’s reviews"],
  });
});

test("an empty form sends nulls and no examples, which clears them", () => {
  assert.deepEqual(appProfilePayload(appProfileDraft(null)), { privacyPolicyUrl: null, supportUrl: null, examples: [] });
});

test("a save sends only the profile fields that changed, so an untouched form sends none", () => {
  const record = { privacyPolicyUrl: "https://hands.build/privacy", supportUrl: null, examples: ["Open a PR"] };
  assert.deepEqual(appProfileChanges(appProfileDraft(record), record), {});
  // A record from a server without the fields: an untouched form still sends nothing.
  assert.deepEqual(appProfileChanges(appProfileDraft({}), {}), {});
  const draft = appProfileDraft(record);
  draft.examples[1] = "Summarize yesterday’s reviews";
  draft.privacyPolicyUrl = "";
  assert.deepEqual(appProfileChanges(draft, record), { privacyPolicyUrl: null, examples: ["Open a PR", "Summarize yesterday’s reviews"] });
  // A new App: only what was filled in.
  const fresh = appProfileDraft(null);
  fresh.supportUrl = "help@hands.build";
  assert.deepEqual(appProfileChanges(fresh, null), { supportUrl: "help@hands.build" });
});

test("profile links read as the design draws them", () => {
  assert.equal(getProfileLinkLabel("https://hands.build/privacy"), "hands.build/privacy");
  assert.equal(getProfileLinkLabel("https://hands.build/help/"), "hands.build/help");
  assert.equal(getProfileLinkLabel("https://hands.build/"), "hands.build");
  assert.equal(getProfileLinkLabel("mailto:help@hands.build"), "help@hands.build");
  assert.equal(getProfileLinkLabel(null), null);
  assert.equal(getProfileLinkLabel(""), null);
});
