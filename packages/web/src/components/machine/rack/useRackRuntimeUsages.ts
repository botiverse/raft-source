import { useEffect, useMemo, useState } from "react";
import { RUNTIME_ACCOUNT_USAGE_PROVIDERS } from "@botiverse/raft-shared";
import type { RuntimeAccountUsageProvider } from "@botiverse/raft-shared";
import type { Machine } from "../../../store/machineStore";
import { runtimeAccountUsageClient } from "../../../utils/runtimeAccountUsageClient";
import { usageProviderForRuntime } from "../../../utils/runtimeUsageProvider";
import { rackUsageTwoLines } from "./rackRuntimeColumns";
import type { RackUsageResults } from "./rackRuntimeColumns";
import { writeRackUsageTwoLines } from "./rackUsageLines";

const USAGE_FETCH_BATCH_SIZE = 18;
const EMPTY_RESULTS: RackUsageResults = {};
/** A read that failed (not allowed, or the request failed): answered, nothing to read ("—"). */
const FAILED_READ = { state: "missing", snapshot: null } as const;

type UsageReads = Readonly<Record<string, { subject: string; results: RackUsageResults }>>;

type PendingUsageUpdate = {
  machineId: string;
  subject: string;
  provider: RuntimeAccountUsageProvider;
  result: NonNullable<RackUsageResults[RuntimeAccountUsageProvider]>;
};

/** The usage providers of a Computer's runtimes, in the providers' order. */
function machineUsageProviders(machine: Machine) {
  const wanted = new Set(machine.runtimes.map(usageProviderForRuntime));
  return RUNTIME_ACCOUNT_USAGE_PROVIDERS.filter((provider) => wanted.has(provider));
}

function mergeUsageUpdates(current: UsageReads, updates: readonly PendingUsageUpdate[]): UsageReads {
  let next: Record<string, { subject: string; results: RackUsageResults }> | null = null;
  for (const { machineId, subject, provider, result } of updates) {
    const base = next ?? current;
    const own = base[machineId];
    const results = own?.subject === subject ? own.results : {};
    if (results[provider] === result) continue;
    // A failed read again keeps what an earlier read answered.
    if (result === FAILED_READ && results[provider]) continue;
    next ??= { ...current };
    next[machineId] = { subject, results: { ...results, [provider]: result } };
  }
  return next ?? current;
}

function startRackUsageSync(
  client: typeof runtimeAccountUsageClient,
  serverId: string,
  targetsKey: string,
  onBatch: (updates: readonly PendingUsageUpdate[]) => void,
): () => void {
  let live = true;
  const targetsByMachine = new Map<string, { subject: string; providers: RuntimeAccountUsageProvider[] }>();
  for (const target of targetsKey.split("\n")) {
    const [machineId, providersKey] = target.split("\0");
    if (!machineId || !providersKey) continue;
    const providerSet = new Set(providersKey.split(","));
    const providers = RUNTIME_ACCOUNT_USAGE_PROVIDERS.filter((candidate) => providerSet.has(candidate));
    if (providers.length === 0) continue;
    targetsByMachine.set(machineId, { subject: `${serverId}\0${target}`, providers });
  }
  if (targetsByMachine.size === 0) return () => {};

  const pendingUpdates = new Map<string, PendingUsageUpdate>();
  const writtenLines = new Map<string, boolean>();
  let flushRafId: number | null = null;
  let flushMicrotaskQueued = false;

  const commitBatch = (list: readonly PendingUsageUpdate[]) => {
    if (!live || list.length === 0) return;
    for (const update of list) {
      if (update.result === FAILED_READ) continue;
      const lineKey = `${update.machineId}\0${update.provider}`;
      const twoLines = rackUsageTwoLines(update.result);
      if (writtenLines.get(lineKey) !== twoLines) {
        writtenLines.set(lineKey, twoLines);
        writeRackUsageTwoLines(serverId, update.machineId, update.provider, twoLines);
      }
    }
    onBatch(list);
  };

  const flush = () => {
    flushRafId = null;
    flushMicrotaskQueued = false;
    if (pendingUpdates.size === 0) return;
    const batch = Array.from(pendingUpdates.values());
    pendingUpdates.clear();
    commitBatch(batch);
  };

  const scheduleFlush = () => {
    if (flushRafId !== null || flushMicrotaskQueued) return;
    if (typeof requestAnimationFrame === "function") {
      flushRafId = requestAnimationFrame(flush);
    } else {
      flushMicrotaskQueued = true;
      queueMicrotask(flush);
    }
  };

  const enqueue = (
    machineId: string,
    subject: string,
    provider: RuntimeAccountUsageProvider,
    result: NonNullable<RackUsageResults[RuntimeAccountUsageProvider]>,
  ) => {
    if (!live) return;
    const key = `${machineId}\0${provider}`;
    // Never let a failed read clobber a fresher snapshot already queued in this frame.
    if (result === FAILED_READ && pendingUpdates.has(key)) return;
    pendingUpdates.set(key, { machineId, subject, provider, result });
    scheduleFlush();
  };

  // Apply synchronous cache hits in a single immediate batch; yield past first
  // paint and dispatch uncached reads in bounded chunks so 60+ Axios requests
  // do not block the initial paint frame of the Computers list.
  const initialHits: PendingUsageUpdate[] = [];
  const uncached: Array<{ machineId: string; subject: string; provider: RuntimeAccountUsageProvider }> = [];
  for (const [machineId, { subject, providers }] of targetsByMachine) {
    for (const provider of providers) {
      const cached = client.peek(serverId, machineId, provider);
      if (cached) {
        initialHits.push({ machineId, subject, provider, result: cached });
      } else {
        uncached.push({ machineId, subject, provider });
      }
    }
  }
  if (initialHits.length > 0) commitBatch(initialHits);

  let dispatchRafId: number | null = null;
  let dispatchTimer: ReturnType<typeof setTimeout> | null = null;
  if (uncached.length > 0) {
    let cursor = 0;
    const dispatchNextBatch = () => {
      dispatchTimer = null;
      if (!live) return;
      const end = Math.min(cursor + USAGE_FETCH_BATCH_SIZE, uncached.length);
      for (; cursor < end; cursor += 1) {
        const { machineId, subject, provider } = uncached[cursor]!;
        client.read(serverId, machineId, provider).then(
          (result) => enqueue(machineId, subject, provider, result),
          () => enqueue(machineId, subject, provider, FAILED_READ),
        );
      }
      if (cursor < uncached.length) {
        dispatchTimer = setTimeout(dispatchNextBatch, 0);
      }
    };
    if (typeof requestAnimationFrame === "function") {
      dispatchRafId = requestAnimationFrame(() => {
        dispatchRafId = null;
        if (live) dispatchTimer = setTimeout(dispatchNextBatch, 0);
      });
    } else {
      dispatchNextBatch();
    }
  }

  const unsubscribe = client.subscribe((change) => {
    if (!live || change.serverId !== serverId) return;
    const target = targetsByMachine.get(change.machineId);
    if (!target || !target.providers.includes(change.provider)) return;
    enqueue(change.machineId, target.subject, change.provider, change.value);
  });

  return () => {
    live = false;
    if (dispatchRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(dispatchRafId);
    }
    if (dispatchTimer !== null) clearTimeout(dispatchTimer);
    if (flushRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(flushRafId);
    }
    pendingUpdates.clear();
    unsubscribe();
  };
}

/**
 * The cached usage reads of each Computer's runtimes (the usage card's
 * client, so its 60s cache is shared), read again whenever a card fetches
 * newer ones. Read once for the whole list, so the list can also sort by
 * them. A Computer `isEnabled` refuses is not in the map (nothing is
 * read); a provider not answered yet is missing from its results (its cell
 * is pending), a failed read is answered as missing. A Computer's results
 * stay the same object while only another's change.
 */
export function useRackRuntimeUsages(
  machines: readonly Machine[],
  serverId: string | null,
  isEnabled: (machine: Machine) => boolean,
): ReadonlyMap<string, RackUsageResults | null> {
  const client = runtimeAccountUsageClient;
  // One line per Computer that reads: "<id>\0<providers>", so the effect
  // restarts only when what is read changes.
  const targets = machines
    .filter((machine) => isEnabled(machine))
    .map((machine) => `${machine.id}\0${machineUsageProviders(machine).join(",")}`);
  const targetsKey = targets.join("\n");
  const [reads, setReads] = useState<UsageReads>({});
  useEffect(() => {
    if (!serverId || !targetsKey) return;
    return startRackUsageSync(client, serverId, targetsKey, (batch) => {
      setReads((current) => mergeUsageUpdates(current, batch));
    });
  }, [client, serverId, targetsKey]);
  return useMemo(() => {
    const byMachine = new Map<string, RackUsageResults | null>();
    for (const target of targetsKey ? targetsKey.split("\n") : []) {
      const machineId = target.split("\0")[0]!;
      const own = reads[machineId];
      byMachine.set(machineId, own?.subject === `${serverId}\0${target}` ? own.results : EMPTY_RESULTS);
    }
    return byMachine;
  }, [reads, serverId, targetsKey]);
}
