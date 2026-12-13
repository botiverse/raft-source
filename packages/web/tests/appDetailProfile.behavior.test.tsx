import assert from "node:assert/strict";
import { useState } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { useIntl } from "react-intl";
import { renderWithIntl } from "./helpers/intl";
import { AppPrivacySection, AppProfileFields, AppSummaryField } from "../src/features/apps/AppProfileFields";
import {
  appProfileChanges,
  appProfileDraft,
  appProfileErrors,
  appProfilePayload,
  hasAppProfileErrors,
} from "../src/features/apps/appProfileDraft";
import type { AppProfileDraft } from "../src/features/apps/appProfileDraft";
import { getProfileLinkLabel } from "../src/features/apps/connected-apps/getDomainFromUrl";

// The App editor's profile fields (one-line description, privacy policy, support, example requests, what it keeps):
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
      <AppSummaryField draft={draft} errors={errors} onChange={setDraft} />
      <AppProfileFields draft={draft} errors={errors} onChange={setDraft} />
      <AppPrivacySection draft={draft} errors={errors} onChange={setDraft} />
      <output data-testid="blocked">{hasAppProfileErrors(errors) ? "blocked" : "ok"}</output>
    </>
  );
}

test("an App's stored profile fills the form: a box per example, and Add example adds one up to three", () => {
  renderWithIntl(<Editor initial={appProfileDraft({ privacyPolicyUrl: "https://hands.build/privacy", supportUrl: null, examples: ["Open a PR"] })} />);
  assert.equal((screen.getByTestId("app-editor-privacy-policy-url") as HTMLInputElement).value, "https://hands.build/privacy");
  assert.equal((screen.getByTestId("app-editor-support-url") as HTMLInputElement).value, "");
  // v33 E2 app-ff-listing: one row per example, then "Add example" (not three fixed boxes).
  assert.deepEqual(screen.getAllByTestId("app-editor-example").map((input) => (input as HTMLInputElement).value), ["Open a PR"]);
  fireEvent.click(screen.getByRole("button", { name: "Add example" }));
  assert.deepEqual(screen.getAllByTestId("app-editor-example").map((input) => (input as HTMLInputElement).value), ["Open a PR", ""]);
  fireEvent.click(screen.getByRole("button", { name: "Add example" }));
  assert.ok(screen.getByRole("textbox", { name: "Example request 3" }));
  assert.ok(screen.queryByRole("button", { name: "Add example" }) === null, "no room for a fourth");
  // Each field says where it shows (Q3).
  assert.equal(screen.getAllByText("Shows under Basic information on its page.").length, 2, "privacy policy and support");
  assert.equal(screen.getByTestId("blocked").textContent, "ok");
});

test("an App with no examples starts with one empty box", () => {
  assert.deepEqual(appProfileDraft(null).examples, [""]);
  assert.deepEqual(appProfileDraft({ examples: [] }).examples, [""]);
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

  fireEvent.click(screen.getByRole("button", { name: "Add example" }));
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
    summary: null,
    privacyPolicyUrl: "https://hands.build/privacy",
    supportUrl: "help@hands.build",
    examples: ["Summarize yesterday’s reviews"],
    dataAccessSummary: null,
  });
});

test("the one-line description and what it keeps: counted as the server counts, each message under its field (#wg-apps-ux:#42)", () => {
  renderWithIntl(<Editor initial={appProfileDraft({ summary: "Standup in one card", dataAccessSummary: "Each day’s updates." })} />);
  const summary = screen.getByTestId("app-editor-summary") as HTMLInputElement;
  const keeps = screen.getByTestId("app-editor-data-access-summary") as HTMLTextAreaElement;
  assert.equal(summary.value, "Standup in one card");
  assert.equal(keeps.value, "Each day’s updates.");
  // Labelled as v33 E2 app-ff-listing draws them, each saying where it shows.
  assert.ok(screen.getByRole("textbox", { name: /^One-line description/u }) === summary, "named by its label");
  assert.ok(screen.getByRole("textbox", { name: /^What it keeps/u }) === keeps, "named by its label");
  assert.ok(screen.getByText("Shows on app cards."));
  const keepsHint = screen.getByText("Shows under Privacy and permissions as “Stated by” you. What it can see in Raft comes from its permissions; you don’t write it.");
  // A native textarea: its hint and its counter are read with it.
  assert.deepEqual((keeps.getAttribute("aria-describedby") ?? "").split(" "), [keepsHint.id, screen.getByTestId("app-editor-data-access-summary-count").id]);
  // raft-ui's counter, in code points after trimming (an emoji is one), read with the field.
  assert.equal(screen.getByTestId("app-editor-summary-count").textContent, "19/120");
  fireEvent.change(summary, { target: { value: `  ${"🙂".repeat(3)}  ` } });
  assert.equal(screen.getByTestId("app-editor-summary-count").textContent, "3/120");
  assert.ok((summary.getAttribute("aria-describedby") ?? "").includes(screen.getByTestId("app-editor-summary-count").id));

  fireEvent.change(summary, { target: { value: "x".repeat(121) } });
  assert.ok(screen.getByText("Shorten it to 120 characters or fewer."));
  assert.equal(summary.getAttribute("aria-invalid"), "true");
  assert.equal(screen.getByTestId("blocked").textContent, "blocked");
  fireEvent.change(summary, { target: { value: "one\ttwo" } });
  assert.ok(screen.getByText("Keep it to one line, without tabs or other control characters; the longer text goes in the full description."));
  fireEvent.change(summary, { target: { value: "\u200B" } });
  assert.ok(screen.getByText("Write something people can read, or leave it empty."));
  fireEvent.change(summary, { target: { value: "Standup in one card" } });
  assert.equal(screen.getByTestId("blocked").textContent, "ok");

  // What it keeps keeps its lines; past 500, or with a control character other than a line break, it waits.
  fireEvent.change(keeps, { target: { value: "Each day’s updates.\nThe summary card." } });
  assert.equal(screen.getByTestId("blocked").textContent, "ok");
  fireEvent.change(keeps, { target: { value: "x".repeat(501) } });
  assert.ok(screen.getByText("Shorten it to 500 characters or fewer."));
  assert.equal(screen.getByTestId("app-editor-data-access-summary-count").textContent, "501/500");
  assert.equal(screen.getByTestId("blocked").textContent, "blocked");
  fireEvent.change(keeps, { target: { value: "tab\there" } });
  assert.ok(screen.getByText("Use plain text: line breaks are fine, tabs and other control characters aren’t."));
  fireEvent.change(keeps, { target: { value: "  Each day’s updates.\nThe summary card.  " } });
  assert.equal(screen.getByTestId("blocked").textContent, "ok");
  assert.deepEqual(
    (({ summary: line, dataAccessSummary }) => ({ line, dataAccessSummary }))(appProfilePayload(lastDraft!)),
    { line: "Standup in one card", dataAccessSummary: "Each day’s updates.\nThe summary card." },
  );
});

test("an empty form sends nulls and no examples, which clears them", () => {
  assert.deepEqual(appProfilePayload(appProfileDraft(null)), { summary: null, privacyPolicyUrl: null, supportUrl: null, examples: [], dataAccessSummary: null });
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
  // Emptied, the one line and what it keeps are cleared (null); untouched, not sent.
  const withText = { ...record, summary: "Standup in one card", dataAccessSummary: "Each day’s updates." };
  assert.deepEqual(appProfileChanges(appProfileDraft(withText), withText), {});
  const cleared = appProfileDraft(withText);
  cleared.summary = " ";
  cleared.dataAccessSummary = "";
  assert.deepEqual(appProfileChanges(cleared, withText), { summary: null, dataAccessSummary: null });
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
