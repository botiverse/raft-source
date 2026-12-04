import type { ServerStartLedgerService } from "../serverStartLedgerService";

/** The server-start ledger a legacy host (`AgentProcessManager`) holds (handed one, or its own): its accepted launches and parked server wakes. */
export function serverStartsOf(manager: object): ServerStartLedgerService {
  return (manager as { serverStartLedgerService: ServerStartLedgerService }).serverStartLedgerService;
}
