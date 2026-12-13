let observeProbe: ((healthy: boolean, error?: unknown) => Promise<void>) | undefined;
export function historyProbeFinished(healthy: boolean, error?: unknown) {
  void observeProbe?.(healthy, error).catch(() => { /* publication failure is counted at source */ });
}

export function setHistoryProbeObserver(observer: typeof observeProbe) { observeProbe = observer; }
