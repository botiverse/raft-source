import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { __setEmailDeliveryObserverForTests, sendBillingNoticeEmail, type EmailDelivery } from "./emailService";
import type { NoticeValues, PlannedNotice } from "./proPricingNotice";
import { formatUsdCents, renderProPricingNoticeEmail } from "./proPricingNoticeEmail";

// The wording cindyz reviews (notice-email artifact, #proj-commercial:#35): one
// whole letter per case, with the planned numbers.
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
      firstNewChargeAt: null, oldPriceRenewalAt: null, refundCents: null, endsAt: null, prepaidEndsAt: null, overbought: false,
      ...values,
    },
  };
}

afterEach(() => __setEmailDeliveryObserverForTests(null));

const ENDS_DEC_20 = "2026-12-20T10:36:57.000Z";
const SECOND_RUN = "2026-12-30T16:00:00.000Z";

test("dearer moving on D: today's price and seats, then the per-person price from its renewal; how it moves", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", { people: 3, seatsNow: 4, currentCents: 4000, newCents: 6000, firstNewChargeAt: "2027-01-09T03:00:00.000Z", overbought: true }));
  assert.equal(email.subject, "Raft Pro pricing is changing for Acme");
  assert.match(email.text, /From December 14, 2026, Raft Pro is priced per person: \$20 per person per month, or \$211\.20 per person per year on annual billing\./);
  assert.match(email.text, /What this means for Acme\s+Today you pay \$40 per month for 4 seats \(people and agents\)\. From your renewal on January 9, 2027, you pay per person instead: you have 3 people on this server, so 3 × \$20 = \$60 per month\. Until then, you won't pay more for the people you have today\.\s+You don't need to do anything\s+On December 14 we'll move your subscription to the new price, with one seat for each person on your server that day\. Your renewal date and payment method stay the same, and the new price is charged automatically from January 9, 2027\./);
  assert.match(email.text, /Until December 14, adding people works as it does today\. From December 14, each person you add is \$20 per month, charged for the rest of your current month\. Agents are free\./);
  assert.match(email.text, /You can also cancel your subscription there at any time/);
  assert.doesNotMatch(email.text, /still at that price|set to end on|If you'd like to keep it|You currently have/);
  assert.match(email.html, /Settings → Plan &amp; billing/);
});

test("dearer annual moving on D: per year, from the annual renewal", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", { interval: "annual", people: 3, seatsNow: 4, currentCents: 42240, newCents: 63360, firstNewChargeAt: "2027-11-24T02:15:03.000Z" }));
  assert.match(email.text, /Today you pay \$422\.40 per year for 4 seats \(people and agents\)\. From your annual renewal on November 24, 2027, you pay per person instead: you have 3 people on this server, so 3 × \$211\.20 = \$633\.60 per year\./);
  assert.match(email.text, /each person you add is \$211\.20 per year, charged for the rest of your current billing year\./);
});

test("dearer at the second run: the renewal before then is at today's price, in the same sentence; moved on the second run", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", {
    people: 3, seatsNow: 4, currentCents: 4000, newCents: 6000, switchAt: SECOND_RUN, overbought: true,
    oldPriceRenewalAt: ENDS_DEC_20, firstNewChargeAt: "2027-01-20T10:36:57.000Z",
  }));
  assert.match(email.text, /Today you pay \$40 per month for 4 seats \(people and agents\), and your renewal on December 20, 2026 is still at that price\. From your renewal on January 20, 2027, you pay per person instead: you have 3 people on this server, so 3 × \$20 = \$60 per month\. Until then, you won't pay more for the people you have today\./);
  assert.match(email.text, /On December 31 we'll move your subscription to the new price/);
  assert.match(email.text, /Until December 31, adding people works as it does today\./);
});

test("dearer and set to end: it ends first, then what keeping it costs; never that we move it", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", {
    interval: "annual", people: 2, seatsNow: 2, currentCents: 21120, newCents: 42240,
    firstNewChargeAt: "2027-06-30T07:48:59.000Z", endsAt: "2027-06-30T07:48:59.000Z",
  }));
  assert.match(email.text, /What this means for Acme\s+Your subscription is set to end on June 30, 2027\. Until then nothing changes, and if you let it end, you won't pay anything more\.\s+If you'd like to keep it\s+Choose Keep Pro in Settings → Plan & billing before June 30, 2027\. Today you pay \$211\.20 per year for 2 seats \(people and agents\)\. From your annual renewal on June 30, 2027, you pay per person instead: you have 2 people on this server, so 2 × \$211\.20 = \$422\.40 per year, with one seat for each person\.\s+Questions\?/);
  assert.doesNotMatch(email.text, /move your subscription|You don't need to do anything|you won't pay more for the people|Adding people|You can also cancel/);
});

test("dearer, set to end before the second run: if kept, that renewal is at today's price", () => {
  const email = renderProPricingNoticeEmail(notice("dearer", {
    people: 3, seatsNow: 4, currentCents: 4000, newCents: 6000, switchAt: SECOND_RUN, overbought: true,
    oldPriceRenewalAt: ENDS_DEC_20, firstNewChargeAt: "2027-01-20T10:36:57.000Z", endsAt: ENDS_DEC_20,
  }));
  assert.match(email.text, /Your subscription is set to end on December 20, 2026\. Until then nothing changes, and if you let it end, you won't pay anything more\.\s+If you'd like to keep it\s+Choose Keep Pro in Settings → Plan & billing before December 20, 2026\. Today you pay \$40 per month for 4 seats \(people and agents\), and your renewal on December 20, 2026 is still at that price\. From your renewal on January 20, 2027, you pay per person instead: you have 3 people on this server, so 3 × \$20 = \$60 per month, with one seat for each person\./);
  assert.doesNotMatch(email.text, /move your subscription|December 31/);
});

test("cheaper: moved and refunded on D, monthly and annual", () => {
  const monthly = renderProPricingNoticeEmail(notice("cheaper", { people: 2, seatsNow: 5, currentCents: 5000, newCents: 4000, refundCents: 637, overbought: true }));
  assert.equal(monthly.subject, "Your Raft Pro price for Acme is going down");
  // The refund is in the first paragraph, right after the price (cindyz 11-30).
  assert.match(monthly.text, /What this means for Acme\s+Today you pay \$50 per month for 5 seats \(people and agents\)\. From December 14 you pay per person instead: you have 2 people on this server, so 2 × \$20 = \$40 per month\. On December 14 we'll also refund the difference for the rest of your current month, about \$6\.37, to the payment method you used\. Refunds usually take 5 to 10 business days to appear\.\s+You don't need to do anything\s+On December 14 we'll move your subscription to the new price, with one seat for each person on your server that day\. Your renewal date and payment method stay the same\./);
  assert.doesNotMatch(monthly.text, /credited to your next invoice|set to end/);
  const annual = renderProPricingNoticeEmail(notice("cheaper", { interval: "annual", people: 1, seatsNow: 4, currentCents: 42240, newCents: 21120, refundCents: 17279, overbought: true }));
  assert.match(annual.text, /you have 1 person on this server, so 1 × \$211\.20 = \$211\.20 per year\./);
  assert.match(annual.text, /per year\. On December 14 we'll also refund the difference for the rest of your current billing year, about \$172\.79, to the payment method you used\./);
});

test("cheaper and set to end: refunded all the same, and it still ends", () => {
  const email = renderProPricingNoticeEmail(notice("cheaper", {
    interval: "annual", people: 1, seatsNow: 4, currentCents: 42240, newCents: 21120, refundCents: 17279, overbought: true, endsAt: "2027-10-08T06:46:50.000Z",
  }));
  assert.match(email.text, /What this means for Acme\s+Today you pay \$422\.40 per year for 4 seats \(people and agents\)\. From December 14 you pay per person instead: you have 1 person on this server, so 1 × \$211\.20 = \$211\.20 per year\. On December 14 we'll also refund the difference for the rest of your current billing year, about \$172\.79, to the payment method you used\. Refunds usually take 5 to 10 business days to appear\.\s+Your subscription is still set to end on October 8, 2027; the refund doesn't change that\. If you'd like to keep it, choose Keep Pro in Settings → Plan & billing before then, and it renews at the new price, with one seat for each person\./);
  assert.doesNotMatch(email.text, /You don't need to do anything|Adding people/);
});

test("the same price: the invoice lines change, the total doesn't", () => {
  const email = renderProPricingNoticeEmail(notice("same", { people: 3, seatsNow: 6, currentCents: 6000, newCents: 6000 }));
  assert.equal(email.subject, "Raft Pro update: agents no longer take seats");
  assert.match(email.text, /Today you pay \$60 per month for 6 seats \(people and agents\)\. From December 14 you pay per person instead: you have 3 people on this server, so 3 × \$20 = \$60 per month, the same total\. Your invoices will show 3 × Raft Pro Seat at the new price instead of 6 × Raft Pro Seat at the old one\./);
  assert.match(email.text, /From December 14, each person you add is \$20 per month, charged for the rest of your current month\. Agents are free\./);
  assert.match(email.text, /You don't need to do anything\. Questions\? Write to contact@raft\.build\./);
  const annual = renderProPricingNoticeEmail(notice("same", { interval: "annual", people: 1, seatsNow: 2, currentCents: 21120, newCents: 21120 }));
  assert.match(annual.text, /Today you pay \$211\.20 per year for 2 seats \(people and agents\)\. From December 14 you pay per person instead: you have 1 person on this server, so 1 × \$211\.20 = \$211\.20 per year, the same total\./);
});

test("the same price and set to end: nothing changes; keeping it costs the same", () => {
  const email = renderProPricingNoticeEmail(notice("same", { interval: "annual", people: 1, seatsNow: 2, currentCents: 21120, newCents: 21120, endsAt: "2027-06-30T07:48:59.000Z" }));
  assert.match(email.text, /What this means for Acme\s+Your subscription is set to end on June 30, 2027\. Until then nothing changes\.\s+If you'd like to keep it\s+Choose Keep Pro in Settings → Plan & billing before June 30, 2027\. Your price stays the same: today you pay \$211\.20 per year for 2 seats \(people and agents\), and per person it's 1 × \$211\.20 = \$211\.20 per year for the 1 person on your server\./);
  assert.doesNotMatch(email.text, /Your invoices will show|Adding people/);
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
