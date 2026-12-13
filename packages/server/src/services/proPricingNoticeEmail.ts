/**
 * The wording of the per-person Pro pricing notice (task #proj-commercial:#35),
 * all of it in this file, English only, as cindyz approves it in the
 * notice-email artifact. One whole letter per case (cindyz 11-30: each case
 * written for itself, never sentences added on by condition): dearer moving on
 * D, dearer at the second run, each of them set to end; cheaper, and set to
 * end; the same, and set to end; prepaid. Monthly and annual differ only in
 * the words for the period. Which letter and which numbers: proPricingNotice.ts.
 * Every value is plain text here; renderLetterEmail escapes it.
 */
import { PRO_PRICING_RULES } from "@botiverse/raft-shared";
import { renderLetterEmail, type LetterBlock } from "./emailService";
import type { PlannedNotice, NoticeValues } from "./proPricingNotice";

/** The zone the dates are written in: D and the notice day are midnights in Beijing (cindyz's dates). */
export const NOTICE_DEFAULT_TIME_ZONE = "Asia/Shanghai";

export interface NoticeRenderOptions {
  timeZone?: string;
}

/** `$60`, `$422.40`, `$1,234.50`. */
export function formatUsdCents(cents: number): string {
  const whole = cents % 100 === 0;
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function formatDate(iso: string, timeZone: string, withYear: boolean): string {
  return new Date(iso).toLocaleDateString("en-US", { timeZone, month: "long", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const MONTHLY = formatUsdCents(Math.round(PRO_PRICING_RULES.person_v2.monthlyUsd * 100));
const ANNUAL = formatUsdCents(Math.round(PRO_PRICING_RULES.person_v2.annualUsd * 100));

/** What every letter needs, written out once. */
function words(notice: PlannedNotice, timeZone: string) {
  const v: NoticeValues = notice.values;
  const date = (iso: string | null) => (iso ? formatDate(iso, timeZone, true) : "");
  return {
    server: notice.serverName,
    startsLong: formatDate(v.startsAt, timeZone, true),
    starts: formatDate(v.startsAt, timeZone, false),
    switchDay: formatDate(v.switchAt, timeZone, false),
    people: count(v.people, "person", "people"),
    peopleCount: String(v.people),
    seats: count(v.seatsNow, "seat", "seats"),
    seatsCount: String(v.seatsNow),
    current: formatUsdCents(v.currentCents),
    next: formatUsdCents(v.newCents),
    per: v.interval === "annual" ? "year" : "month",
    firstNewCharge: date(v.firstNewChargeAt),
    oldPriceRenewal: date(v.oldPriceRenewalAt),
    refund: v.refundCents === null ? "" : formatUsdCents(v.refundCents),
    endsOn: date(v.endsAt),
    prepaidEnd: date(v.prepaidEndsAt),
    unit: v.interval === "annual" ? ANNUAL : MONTHLY,
    renewal: v.interval === "annual" ? "annual renewal" : "renewal",
    rest: v.interval === "annual" ? "billing year" : "month",
  };
}

type Words = ReturnType<typeof words>;
type Letter = { subject: string; blocks: LetterBlock[] };

const p = (paragraph: string): LetterBlock => ({ paragraph });
const h = (heading: string): LetterBlock => ({ heading });

function opening(w: Words): LetterBlock[] {
  return [
    p("Hi,"),
    p(`From ${w.startsLong}, Raft Pro is priced per person: ${MONTHLY} per person per month, or ${ANNUAL} per person per year on annual billing. Each person on your server takes one seat. Agents no longer take seats, so you can add as many as you need at no extra cost.`),
    h(`What this means for ${w.server}`),
  ];
}

/** `you have 3 people on this server, so 3 × $20 = $60 per month` */
const perPerson = (w: Words) => `you have ${w.people} on this server, so ${w.peopleCount} × ${w.unit} = ${w.next} per ${w.per}`;
const today = (w: Words) => `Today you pay ${w.current} per ${w.per} for ${w.seats} (people and agents)`;

const QUESTIONS = p("Questions? Write to contact@raft.build.");
const SIGNATURE = p("The Raft team");

/** What a dearer subscription that stays is told after its prices: moved on `switchDay`, charged from its renewal. */
function dearerStaying(w: Words): LetterBlock[] {
  return [
    h("You don't need to do anything"),
    p(`On ${w.switchDay} we'll move your subscription to the new price, with one seat for each person on your server that day. Your renewal date and payment method stay the same, and the new price is charged automatically from ${w.firstNewCharge}.`),
    h("Adding people and agents"),
    p(`Until ${w.switchDay}, adding people works as it does today. From ${w.switchDay}, each person you add is ${w.unit} per ${w.per}, charged for the rest of your current ${w.rest}. Agents are free.`),
    h("If you'd like to pay less"),
    p(`Remove members who no longer need access before ${w.switchDay}. If people leave after that, lower your seats in Settings → Plan & billing so you aren't billed for empty seats. You can also cancel your subscription there at any time; it stays active until the end of the period you've paid for.`),
    QUESTIONS,
    SIGNATURE,
  ];
}

/** Dearer, moved on D, the new price from its next renewal. */
function dearerOnSwitchDay(w: Words): Letter {
  return {
    subject: `Raft Pro pricing is changing for ${w.server}`,
    blocks: [
      ...opening(w),
      p(`${today(w)}. From your ${w.renewal} on ${w.firstNewCharge}, you pay per person instead: ${perPerson(w)}. Until then, you won't pay more for the people you have today.`),
      ...dearerStaying(w),
    ],
  };
}

/** Dearer, renewing between D and the second run: that renewal at today's price, moved at the second run. */
function dearerSecondRun(w: Words): Letter {
  return {
    subject: `Raft Pro pricing is changing for ${w.server}`,
    blocks: [
      ...opening(w),
      p(`${today(w)}, and your ${w.renewal} on ${w.oldPriceRenewal} is still at that price. From your ${w.renewal} on ${w.firstNewCharge}, you pay per person instead: ${perPerson(w)}. Until then, you won't pay more for the people you have today.`),
      ...dearerStaying(w),
    ],
  };
}

/** Dearer and set to end: not moved; the new price only if they keep it, from the renewal it would have. */
function dearerEnding(w: Words): Letter {
  return {
    subject: `Raft Pro pricing is changing for ${w.server}`,
    blocks: [
      ...opening(w),
      p(`Your subscription is set to end on ${w.endsOn}. Until then nothing changes, and if you let it end, you won't pay anything more.`),
      h("If you'd like to keep it"),
      p(`Choose Keep Pro in Settings → Plan & billing before ${w.endsOn}. ${today(w)}. From your ${w.renewal} on ${w.firstNewCharge}, you pay per person instead: ${perPerson(w)}, with one seat for each person.`),
      QUESTIONS,
      SIGNATURE,
    ],
  };
}

/** Dearer, set to end between D and the second run: if kept, that renewal is at today's price. */
function dearerEndingSecondRun(w: Words): Letter {
  return {
    subject: `Raft Pro pricing is changing for ${w.server}`,
    blocks: [
      ...opening(w),
      p(`Your subscription is set to end on ${w.endsOn}. Until then nothing changes, and if you let it end, you won't pay anything more.`),
      h("If you'd like to keep it"),
      p(`Choose Keep Pro in Settings → Plan & billing before ${w.endsOn}. ${today(w)}, and your ${w.renewal} on ${w.oldPriceRenewal} is still at that price. From your ${w.renewal} on ${w.firstNewCharge}, you pay per person instead: ${perPerson(w)}, with one seat for each person.`),
      QUESTIONS,
      SIGNATURE,
    ],
  };
}

/**
 * The new price and the refund, said the same way to every cheaper one: in the first paragraph,
 * right after the price (cindyz 11-30: under "You don't need to do anything" it was missed).
 */
const cheaperPrice = (w: Words) => `${today(w)}. From ${w.starts} you pay per person instead: ${perPerson(w)}. On ${w.starts} we'll also refund the difference for the rest of your current ${w.rest}, about ${w.refund}, to the payment method you used. Refunds usually take 5 to 10 business days to appear.`;

/** Cheaper: moved on D, the rest of the period's difference refunded. */
function cheaper(w: Words): Letter {
  return {
    subject: `Your Raft Pro price for ${w.server} is going down`,
    blocks: [
      ...opening(w),
      p(cheaperPrice(w)),
      h("You don't need to do anything"),
      p(`On ${w.starts} we'll move your subscription to the new price, with one seat for each person on your server that day. Your renewal date and payment method stay the same.`),
      h("Adding people and agents"),
      p(`From ${w.starts}, each person you add is ${w.unit} per ${w.per}, charged for the rest of your current ${w.rest}. Agents are free.`),
      QUESTIONS,
      SIGNATURE,
    ],
  };
}

/** Cheaper and set to end: moved and refunded on D all the same (cindyz 11-30), and it still ends. */
function cheaperEnding(w: Words): Letter {
  return {
    subject: `Your Raft Pro price for ${w.server} is going down`,
    blocks: [
      ...opening(w),
      p(cheaperPrice(w)),
      p(`Your subscription is still set to end on ${w.endsOn}; the refund doesn't change that. If you'd like to keep it, choose Keep Pro in Settings → Plan & billing before then, and it renews at the new price, with one seat for each person.`),
      QUESTIONS,
      SIGNATURE,
    ],
  };
}

/** The same total: the invoice lines change (cindyz, notice-email artifact v4: both counts said). */
function same(w: Words): Letter {
  return {
    subject: "Raft Pro update: agents no longer take seats",
    blocks: [
      ...opening(w),
      p(`${today(w)}. From ${w.starts} you pay per person instead: ${perPerson(w)}, the same total. Your invoices will show ${w.peopleCount} × Raft Pro Seat at the new price instead of ${w.seatsCount} × Raft Pro Seat at the old one.`),
      h("Adding people and agents"),
      p(`From ${w.starts}, each person you add is ${w.unit} per ${w.per}, charged for the rest of your current ${w.rest}. Agents are free.`),
      p("You don't need to do anything. Questions? Write to contact@raft.build."),
      SIGNATURE,
    ],
  };
}

/** The same total and set to end: not moved; keeping it costs what it does today. */
function sameEnding(w: Words): Letter {
  return {
    subject: "Raft Pro update: agents no longer take seats",
    blocks: [
      ...opening(w),
      p(`Your subscription is set to end on ${w.endsOn}. Until then nothing changes.`),
      h("If you'd like to keep it"),
      p(`Choose Keep Pro in Settings → Plan & billing before ${w.endsOn}. Your price stays the same: today you pay ${w.current} per ${w.per} for ${w.seats} (people and agents), and per person it's ${w.peopleCount} × ${w.unit} = ${w.next} per ${w.per} for the ${w.people} on your server.`),
      QUESTIONS,
      SIGNATURE,
    ],
  };
}

function prepaid(w: Words): Letter {
  return {
    subject: `Raft Pro pricing is changing on ${w.starts}`,
    blocks: [
      p("Hi,"),
      p(`From ${w.startsLong}, Raft Pro is priced per person, and agents no longer take seats.`),
      p(`Your prepaid Pro for ${w.server} stays as it is until ${w.prepaidEnd}: you keep the ${w.seats} you paid for, with nothing more to pay. From ${w.starts}, each seat covers one person and agents no longer take seats, so you can add as many agents as you need.`),
      p(`From ${w.starts}, renewing or adding seats uses the new price: ${MONTHLY} per person for 1 month, or ${ANNUAL} per person for 12 months.`),
      QUESTIONS,
      SIGNATURE,
    ],
  };
}

/** The one letter for a notice's case. */
function letterFor(notice: PlannedNotice, w: Words): Letter {
  const { endsAt, oldPriceRenewalAt } = notice.values;
  switch (notice.letter) {
    case "dearer":
      if (endsAt) return oldPriceRenewalAt ? dearerEndingSecondRun(w) : dearerEnding(w);
      return oldPriceRenewalAt ? dearerSecondRun(w) : dearerOnSwitchDay(w);
    case "cheaper":
      return endsAt ? cheaperEnding(w) : cheaper(w);
    case "same":
      return endsAt ? sameEnding(w) : same(w);
    case "prepaid":
      return prepaid(w);
  }
}

/** The email for one planned notice; the same for every owner of the server (it names no one). */
export function renderProPricingNoticeEmail(notice: PlannedNotice, options: NoticeRenderOptions = {}): { subject: string; html: string; text: string } {
  const w = words(notice, options.timeZone ?? NOTICE_DEFAULT_TIME_ZONE);
  const { subject, blocks } = letterFor(notice, w);
  return { subject, ...renderLetterEmail(blocks) };
}
