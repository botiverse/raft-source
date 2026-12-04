import type { ProviderLimitLedgerService } from "../providerLimitLedgerService";

/** The provider-limit ledger service a legacy host (`AgentProcessManager`) holds (handed one, or its own): its ledger and credentials change. */
export function providerLimitsOf(manager: object): ProviderLimitLedgerService {
  return (manager as { providerLimitLedgerService: ProviderLimitLedgerService }).providerLimitLedgerService;
}
