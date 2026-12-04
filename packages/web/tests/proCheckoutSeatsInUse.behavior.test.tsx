import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import type { PrepaidOffer } from "@botiverse/raft-shared";

import { ProCheckoutChoices, useProCheckoutDraft } from "../src/components/billing/ProOffer";
import type { BillingInfo } from "../src/store/serverStore";
import { TestIntlProvider } from "./helpers/intl";

// The checkout's seats row says why the seats start where they do (cindyz,
// #proj-commercial:83cff16f): the seats the server already uses, broken down as
// Plan & billing shows them, or Pro's floor (two under seat_v1, one under
// person_v2). Never "Pro starts at N" for a minimum that is really this server's usage.

function billingWith(humans: number, agents: number): BillingInfo {
  return { usage: { humans, agents, universalSeats: humans + agents / 10 } } as unknown as BillingInfo;
}

const RENEWAL_OFFER: PrepaidOffer = {
  unavailableReason: null,
  periods: [{ months: 1, unitAmount: 1000, currency: "usd" }, { months: 12, unitAmount: 10560, currency: "usd" }],
  graceDays: 3,
  minimumSeatQuantity: 8,
  defaultSeatQuantity: 8,
  renewalStartsAt: null,
} as PrepaidOffer;

function Choices({ billing, renewal }: { billing: BillingInfo; renewal?: PrepaidOffer }) {
  const draft = useProCheckoutDraft(renewal ? { offer: renewal, only: true } : undefined, { billing });
  return <ProCheckoutChoices draft={draft} busy={false} testIdPrefix="t" />;
}

function renderChoices(billing: BillingInfo, renewal?: PrepaidOffer) {
  render(
    <TestIntlProvider locale="en">
      <Choices billing={billing} renewal={renewal} />
    </TestIntlProvider>,
  );
}

const detailsFor = (term: string) => screen.getByText(term).nextElementSibling?.textContent;

afterEach(() => {
  cleanup();
});

test("a whole number of seats in use is said as it is, with no Agents row when there are none", () => {
  renderChoices(billingWith(6, 0));
  assert.equal(screen.getByTestId("t-seats").textContent, "6");
  assert.equal(screen.getByTestId("t-seats-in-use").textContent, "In use on this server: 6 seats.");
  assert.equal(detailsFor("6 people"), "6 seats");
  assert.ok(screen.queryByText(/agents?$/) === null, "absent");
  assert.ok(screen.queryByText(/Pro starts at/) === null, "absent");
});

test("seats in use with a fraction say they are rounded up, and the rows add up to it", () => {
  renderChoices(billingWith(4, 15));
  assert.equal(screen.getByTestId("t-seats").textContent, "6");
  assert.equal(screen.getByTestId("t-seats-in-use").textContent, "In use on this server: 5.5 seats, rounded up to 6.");
  assert.equal(detailsFor("4 people"), "4 seats");
  assert.equal(detailsFor("15 agents"), "1.5 seats (1 per 10 agents)");
});

test("ten agents are one seat, said in the singular, with the rule beside it", () => {
  renderChoices(billingWith(2, 10));
  assert.equal(screen.getByTestId("t-seats-in-use").textContent, "In use on this server: 3 seats.");
  assert.equal(detailsFor("2 people"), "2 seats");
  assert.equal(detailsFor("10 agents"), "1 seat (1 per 10 agents)");
});

test("below two seats in use, the row keeps Pro's floor of two and its note", () => {
  renderChoices(billingWith(1, 0));
  assert.equal(screen.getByTestId("t-seats").textContent, "2");
  assert.ok(screen.getByText("Pro starts at 2 seats."));
  assert.ok(screen.getByText("A seat covers 1 person or 10 agents."));
  assert.ok(screen.queryByTestId("t-seats-in-use") === null, "absent");
  assert.ok(screen.queryByTestId("t-seats-breakdown") === null, "absent");
});

test("an Alipay renewal whose minimum is above what this page read says the seats in use, without the older breakdown", () => {
  renderChoices(billingWith(4, 15), RENEWAL_OFFER);
  assert.equal(screen.getByTestId("t-seats").textContent, "8");
  assert.equal(screen.getByTestId("t-seats-in-use").textContent, "In use on this server: 8 seats.");
  assert.ok(screen.queryByTestId("t-seats-breakdown") === null, "absent");
  assert.ok(screen.queryByText(/Pro starts at/) === null, "absent");
});

// Per-person pricing (person_v2, task #proj-commercial:#35): the server says so in
// `billing.pricing`; agents take no seat, Pro starts at one, and a seat costs $20.
function personBillingWith(humans: number, agents: number): BillingInfo {
  return { pricing: "person_v2", usage: { humans, agents, universalSeats: humans } } as unknown as BillingInfo;
}

test("per person: the seats in use are the people, agents add none, and each seat is priced at $20", () => {
  renderChoices(personBillingWith(3, 25));
  assert.equal(screen.getByTestId("t-seats").textContent, "3");
  assert.equal(screen.getByTestId("t-seats-in-use").textContent, "In use on this server: 3 seats.");
  assert.equal(detailsFor("3 people"), "3 seats");
  assert.ok(screen.queryByText(/agents?$/) === null, "no Agents row");
  assert.ok(screen.getByText("$20 / seat / mo"));
  assert.ok(screen.getByText("$17.60 / seat / mo"));
  // What the owner pays: 3 people at $211.20 a year (yearly is the default).
  assert.equal(screen.getByTestId("t-total").textContent, "$633.60 / year");
});

test("before the server says which pricing it is on, nothing is priced or counted", () => {
  render(
    <TestIntlProvider locale="en">
      <Choices billing={null as unknown as BillingInfo} />
    </TestIntlProvider>,
  );
  assert.ok(screen.getByTestId("t-pricing-loading"));
  assert.ok(screen.queryByTestId("t-total") === null, "no total");
  assert.ok(screen.queryByText(/\$/) === null, "no price");
});

test("per person: before usage is read, Pro starts at one seat and the note says agents take none", () => {
  render(
    <TestIntlProvider locale="en">
      <Choices billing={{ pricing: "person_v2" } as unknown as BillingInfo} />
    </TestIntlProvider>,
  );
  assert.equal(screen.getByTestId("t-seats").textContent, "1");
  assert.ok(screen.getByText("Pro starts at 1 seat."));
  assert.ok(screen.getByText("A seat covers 1 person. Agents don't take seats."));
});
