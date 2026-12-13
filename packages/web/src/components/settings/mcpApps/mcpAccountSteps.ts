import type { McpAppReasonStep } from "../../../features/apps/mcpAppStatusReason";

/**
 * What an App's Accounts lets the top notice (McpAppStatusNotice) do for its step, through Accounts' own flows: Sign in
 * opens Connect account on the shared account, Sign in again signs the one account that ran out in again, Add key opens
 * where a key is added (#proj-workspace:#507). Called in the click, so a sign-in's popup opens in it. `start` answers
 * whether something now holds focus for it (a dialog, a sign-in, a row's button); false (busy, several accounts to
 * choose from in the older UI, nothing the viewer may connect, or an add form opened under the rows) leaves the caller
 * to bring Accounts into view.
 */
export interface McpAccountSteps {
  start: (step: McpAppReasonStep) => boolean;
}
