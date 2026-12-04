/**
 * The wording of the per-person Pro pricing notice (task #proj-commercial:#35),
 * all of it in this file: four letters (dearer, cheaper, the same, prepaid),
 * English only, as cindyz approves it in the notice-email artifact
 * (pt_63090d95, v2). Which letter and which numbers: proPricingNotice.ts.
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
    nextRenewal: date(v.nextRenewalAt),
    refund: v.refundCents === null ? "" : formatUsdCents(v.refundCents),
    endsOn: date(v.endsAt),
    prepaidEnd: date(v.prepaidEndsAt),
  };
}

const p = (paragraph: string): LetterBlock => ({ paragraph });
const h = (heading: string): LetterBlock => ({ heading });

function opening(w: ReturnType<typeof words>): LetterBlock[] {
  return [
    p("Hi,"),
    p(`From ${w.startsLong}, Raft Pro is priced per person: ${MONTHLY} per person per month, or ${ANNUAL} per person per year on annual billing. Each person on your server takes one seat. Agents no longer take seats, so you can add as many as you need at no extra cost.`),
    h(`What this means for ${w.server}`),
  ];
}

const QUESTIONS = p("Questions? Write to contact@raft.build.");
const SIGNATURE = p("The Raft team");

function dearer(notice: PlannedNotice, w: ReturnType<typeof words>): { subject: string; blocks: LetterBlock[] } {
  const v = notice.values;
  const blocks = opening(w);
  blocks.push(v.interval === "annual"
    ? p(`You have ${w.people} on this server. From your annual renewal on ${w.firstNewCharge}, your price will be ${w.peopleCount} × ${ANNUAL} = ${w.next} per year. Today you pay ${w.current} per year.`)
    : p(`You have ${w.people} on this server. From your renewal on ${w.firstNewCharge}, your price will be ${w.peopleCount} × ${MONTHLY} = ${w.next} per month. Today you pay ${w.current} per month.`));
  if (v.oldPriceRenewalAt) blocks.push(p(`Your renewal on ${w.oldPriceRenewal} is still at today's price.`));
  if (v.overbought) blocks.push(p(`You currently have ${w.seats}. On ${w.switchDay}, we'll set your seats to the number of people on the server.`));
  if (v.endsAt) blocks.push(p(`Your subscription is set to end on ${w.endsOn}. If you decide to keep it, the new price above applies; if not, nothing changes before it ends.`));
  blocks.push(
    p(`Until ${w.firstNewCharge}, you won't pay more for the people you have today.`),
    h("You don't need to do anything"),
    p(`Your subscription, renewal date and payment method stay the same. On ${w.switchDay} we'll move your subscription to the new price, based on the number of people on your server that day, and the new price is charged automatically from ${w.firstNewCharge}.`),
    h("Adding people and agents"),
    p(`Until ${w.switchDay}, adding people works as it does today. From ${w.switchDay}, each person you add is ${MONTHLY} per month (annual: ${ANNUAL} per year), charged for the time left in your billing period. Agents are free.`),
    h("If you'd like to pay less"),
    p(`Remove members who no longer need access before ${w.switchDay}. If people leave after that, lower your seats in Settings → Plan & billing so you aren't billed for empty seats. You can also cancel your subscription there at any time; it stays active until the end of the period you've paid for.`),
    QUESTIONS,
    SIGNATURE,
  );
  return { subject: `Raft Pro pricing is changing for ${w.server}`, blocks };
}

function cheaper(notice: PlannedNotice, w: ReturnType<typeof words>): { subject: string; blocks: LetterBlock[] } {
  const v = notice.values;
  const blocks = opening(w);
  blocks.push(v.interval === "annual"
    ? p(`You have ${w.people} on this server, so from ${w.starts} your price will be ${w.peopleCount} × ${ANNUAL} = ${w.next} per year, down from ${w.current}. On ${w.starts} we'll refund the difference for the rest of your current billing year, about ${w.refund}, to the payment method you used. Refunds usually take 5 to 10 business days to appear.`)
    : p(`You have ${w.people} on this server, so from ${w.starts} your price will be ${w.peopleCount} × ${MONTHLY} = ${w.next} per month, down from ${w.current}. The difference for the rest of your current month is credited to your next invoice on ${w.nextRenewal}.`));
  if (v.overbought) blocks.push(p(`You currently have ${w.seats}. On ${w.starts}, we'll set your seats to the number of people on the server.`));
  if (v.endsAt) blocks.push(p(`Your subscription is set to end on ${w.endsOn}. If you decide to keep it, the new price above applies; if not, nothing changes before it ends.`));
  blocks.push(
    h("You don't need to do anything"),
    p(`Your subscription, renewal date and payment method stay the same. The new price is based on the number of people on your server on ${w.starts}.`),
    h("Adding people and agents"),
    p(`From ${w.starts}, each person you add is ${MONTHLY} per month (annual: ${ANNUAL} per year), charged for the time left in your billing period. Agents are free.`),
    QUESTIONS,
    SIGNATURE,
  );
  return { subject: `Your Raft Pro price for ${w.server} is going down`, blocks };
}

function same(notice: PlannedNotice, w: ReturnType<typeof words>): { subject: string; blocks: LetterBlock[] } {
  const blocks = opening(w);
  blocks.push(p(`Your price stays at ${w.current} per ${w.per}. From ${w.starts} your invoices will show ${w.peopleCount} × Raft Pro Seat at the new price instead of ${w.seatsCount} × Raft Pro Seat at the old one. The total is the same.`));
  if (notice.values.endsAt) blocks.push(p(`Your subscription is set to end on ${w.endsOn}. If you decide to keep it, your price stays the same.`));
  blocks.push(
    h("Adding people and agents"),
    p(`From ${w.starts}, each person you add is ${MONTHLY} per month (annual: ${ANNUAL} per year), charged for the time left in your billing period. Agents are free.`),
    p("You don't need to do anything. Questions? Write to contact@raft.build."),
    SIGNATURE,
  );
  return { subject: "Raft Pro update: agents no longer take seats", blocks };
}

function prepaid(_notice: PlannedNotice, w: ReturnType<typeof words>): { subject: string; blocks: LetterBlock[] } {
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

const LETTERS = { dearer, cheaper, same, prepaid } as const;

/** The email for one planned notice; the same for every owner of the server (it names no one). */
export function renderProPricingNoticeEmail(notice: PlannedNotice, options: NoticeRenderOptions = {}): { subject: string; html: string; text: string } {
  const w = words(notice, options.timeZone ?? NOTICE_DEFAULT_TIME_ZONE);
  const { subject, blocks } = LETTERS[notice.letter](notice, w);
  return { subject, ...renderLetterEmail(blocks) };
}
