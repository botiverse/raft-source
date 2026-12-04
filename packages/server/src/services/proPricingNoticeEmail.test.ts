import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { __setEmailDeliveryObserverForTests, sendBillingNoticeEmail, type EmailDelivery } from "./emailService";
import type { NoticeValues, PlannedNotice } from "./proPricingNotice";
import { formatUsdCents, renderProPricingNoticeEmail } from "./proPricingNoticeEmail";

// The wording cindyz reviews (notice-email artifact v2, #proj-commercial:#35):
// each letter's sentences appear only when they apply, with the planned numbers.
const D = "2026-12-13T16:00:00.000Z";

function notice(letter: PlannedNotice["letter"], values: Partial<NoticeValues>, serverName = "Acme"): PlannedNotice {
  return {
    serverId: "s1",
    stripeSubscriptionId: "sub_1",
    serverName,
    letter,
    variant: letter,
    from: "test",
    recipients: [{ userId: "u1", name: "Ada", email: "ada@example.com" }],
    values: {
      interval: "monthly", people: 5, seatsNow: 6, currentCents: 6000, newCents: 10000, startsAt: D, switchAt: D,
      firstNewChargeAt: null, oldPriceRenewalAt: null, nextRenewalAt: null, refundCents: null, endsAt: null, prepaidEndsAt: null, overbought: false,
      ...values,
    },
  };
}

afterEach(() => __setEmailDeliveryObserverForTests(null));

test("dearer monthly moving on D: the price from its renewal, nothing about a second run or ending", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", { firstNewChargeAt: "2027-01-01T03:00:00.000Z", overbought: true }));
  assert.equal(email.subject, "Raft Pro pricing is changing for Acme");
  assert.match(email.text, /From December 14, 2026, Raft Pro is priced per person: \$20 per person per month, or \$211\.20 per person per year on annual billing\./);
  assert.match(email.text, /You have 5 people on this server\. From your renewal on January 1, 2027, your price will be 5 × \$20 = \$100 per month\. Today you pay \$60 per month\./);
  assert.match(email.text, /You currently have 6 seats\. On December 14, we'll set your seats to the number of people on the server\./);
  assert.match(email.text, /Until January 1, 2027, you won't pay more for the people you have today\./);
  assert.match(email.text, /Until December 14, adding people works as it does today\. From December 14, each person you add is \$20 per month/);
  assert.match(email.text, /Settings → Plan & billing/);
  assert.doesNotMatch(email.text, /still at today's price|set to end on/);
  assert.match(email.html, /Settings → Plan &amp; billing/);
});

test("dearer monthly at the second run: its renewal before then stays at today's price; the switch day is the second run's", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", {
    people: 1, seatsNow: 1, currentCents: 1000, newCents: 2000, switchAt: "2026-12-30T16:00:00.000Z",
    oldPriceRenewalAt: "2026-12-20T10:36:57.000Z", firstNewChargeAt: "2027-01-20T10:36:57.000Z", endsAt: "2026-12-20T10:36:57.000Z",
  }));
  assert.match(email.text, /You have 1 person on this server\. From your renewal on January 20, 2027, your price will be 1 × \$20 = \$20 per month\. Today you pay \$10 per month\./);
  assert.match(email.text, /Your renewal on December 20, 2026 is still at today's price\./);
  assert.match(email.text, /On December 31 we'll move your subscription to the new price/);
  assert.match(email.text, /Your subscription is set to end on December 20, 2026\. If you decide to keep it, the new price above applies; if not, nothing changes before it ends\./);
  assert.doesNotMatch(email.text, /You currently have/);
});

test("dearer annual: from the annual renewal, per year", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", { interval: "annual", people: 3, seatsNow: 4, currentCents: 42240, newCents: 63360, firstNewChargeAt: "2027-11-24T02:15:03.000Z" }));
  assert.match(email.text, /From your annual renewal on November 24, 2027, your price will be 3 × \$211\.20 = \$633\.60 per year\. Today you pay \$422\.40 per year\./);
});

test("cheaper: monthly credits the next invoice, annual refunds about the difference", () => {
  const monthly = renderProPricingNoticeEmail(notice("cheaper", { people: 2, seatsNow: 5, currentCents: 5000, newCents: 4000, nextRenewalAt: "2027-01-02T10:00:00.000Z", overbought: true }));
  assert.equal(monthly.subject, "Your Raft Pro price for Acme is going down");
  assert.match(monthly.text, /You have 2 people on this server, so from December 14 your price will be 2 × \$20 = \$40 per month, down from \$50\. The difference for the rest of your current month is credited to your next invoice on January 2, 2027\./);
  assert.match(monthly.text, /You currently have 5 seats\. On December 14, we'll set your seats/);
  assert.match(monthly.text, /The new price is based on the number of people on your server on December 14\./);
  const annual = renderProPricingNoticeEmail(notice("cheaper", { interval: "annual", people: 1, seatsNow: 4, currentCents: 42240, newCents: 21120, refundCents: 17279 }));
  assert.match(annual.text, /so from December 14 your price will be 1 × \$211\.20 = \$211\.20 per year, down from \$422\.40\. On December 14 we'll refund the difference for the rest of your current billing year, about \$172\.79, to the payment method you used\./);
});

test("the same price: the invoice lines change, the total doesn't", () => {
  const email = renderProPricingNoticeEmail(notice("same", { people: 3, seatsNow: 6, currentCents: 6000, newCents: 6000, endsAt: "2027-06-30T07:48:59.000Z" }));
  assert.equal(email.subject, "Raft Pro update: agents no longer take seats");
  assert.match(email.text, /Your price stays at \$60 per month\. From December 14 your invoices will show 3 × Raft Pro Seat at the new price instead of 6 × Raft Pro Seat at the old one\. The total is the same\./);
  assert.match(email.text, /Your subscription is set to end on June 30, 2027\. If you decide to keep it, your price stays the same\./);
  assert.match(email.text, /You don't need to do anything\. Questions\? Write to contact@raft\.build\./);
});

test("prepaid: the seats paid for stay until the end, renewing uses the new price", () => {
  const email = renderProPricingNoticeEmail(notice("prepaid", { interval: null, seatsNow: 1, prepaidEndsAt: "2027-03-03T00:00:00.000Z" }));
  assert.equal(email.subject, "Raft Pro pricing is changing on December 14");
  assert.match(email.text, /Your prepaid Pro for Acme stays as it is until March 3, 2027: you keep the 1 seat you paid for, with nothing more to pay\./);
  assert.match(email.text, /renewing or adding seats uses the new price: \$20 per person for 1 month, or \$211\.20 per person for 12 months\./);
});

test("a server name is text, never markup, in the html", () => {
  const email = renderProPricingNoticeEmail(notice("same", { currentCents: 6000, newCents: 6000 }, `<img src=x onerror="a()">&co`));
  assert.ok(!email.html.includes("<img src=x"), "the name must be escaped");
  assert.match(email.html, /&lt;img src=x onerror=&quot;a\(\)&quot;&gt;&amp;co/);
  assert.match(email.text, /What this means for <img src=x onerror="a\(\)">&co/);
});

test("amounts are dollars, with cents only when there are some", () => {
  assert.deepEqual([formatUsdCents(6000), formatUsdCents(42240), formatUsdCents(123450), formatUsdCents(17279)], ["$60", "$422.40", "$1,234.50", "$172.79"]);
});

test("the notice goes from the paid-plan sender, replies to contact@raft.build", async () => {
  const deliveries: EmailDelivery[] = [];
  __setEmailDeliveryObserverForTests((delivery) => {
    deliveries.push(delivery);
  });
  await sendBillingNoticeEmail("ada@example.com", { subject: "S", html: "<p>H</p>", text: "T" }, "key-1");
  assert.deepEqual(deliveries.map((d) => [d.from, d.replyTo, d.to, d.subject, d.text]), [["Raft <notifications@raft.build>", "contact@raft.build", "ada@example.com", "S", "T"]]);
});
