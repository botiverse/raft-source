import { PRO_AGENT_SEAT_BLOCK_SIZE, seatTenths } from "@botiverse/raft-shared";
import type { ProPricing } from "@botiverse/raft-shared";
import { billingPricing, agentsTakeSeats } from "../../store/billingInfo";
import type { BillingInfo } from "../../store/billingInfo";

export interface AgentCreateSeats {
  /** The server's pricing, as the server resolved it. */
  pricing: ProPricing;
  /** The seats bought, when the in-place Add seats applies to creating an agent; else null. */
  seatCapacity: number | null;
  /** Tenths of a seat in use now. */
  usedTenths: number;
  /** Seats one more agent would be short of. */
  seatsShort: number;
}

/**
 * What creating one more agent means for a Pro server's seats (task #10). Under
 * per-person pricing (person_v2, task #proj-commercial:#35) an agent takes no seat:
 * no seat line under the title and never short, so no Add seats for it.
 */
export function agentCreateSeats(billing: BillingInfo | null | undefined, seatAddEnabled: boolean): AgentCreateSeats {
  const pricing = billingPricing(billing);
  const capacity = billing?.capacity;
  const seatCapacity = seatAddEnabled && agentsTakeSeats(pricing) && capacity && capacity.maxUniversalSeats !== -1 ? capacity.maxUniversalSeats : null;
  const usedTenths = seatTenths(billing?.usage?.humans ?? 0, billing?.usage?.agents ?? 0, pricing);
  const seatsShort = seatCapacity === null ? 0 : refusedAgentSeatsShort(usedTenths, seatCapacity);
  return { pricing, seatCapacity, usedTenths, seatsShort };
}

/** Seats short for one more agent (a tenth of a seat), from the tenths in use and the seats bought. */
export function refusedAgentSeatsShort(usedTenths: number, seats: number): number {
  return Math.max(0, Math.ceil((usedTenths + 1) / PRO_AGENT_SEAT_BLOCK_SIZE) - seats);
}
