import {
  RECOMMENDED_RUNTIME_IDS,
  RUNTIMES,
  RUNTIME_CAPABILITY_PROVENANCE_BY_FIELD,
  RUNTIME_RAFT_CAPABILITIES_BY_HOST,
  getRuntimeCapabilityRecord,
  getRuntimeDefaultCapabilityHost,
  isOarOnlyRuntime,
  type RuntimeAuthExpiryDetection,
  type RuntimeCapabilityHostRoute,
  type RuntimeCapabilityProvenance,
  type RuntimeCapabilityRecord,
  type RuntimeModelListSyncMode,
  type RuntimeQuotaDetectionLevel,
  type RuntimeQuotaResetTimeSupport,
} from "./runtimeCatalog";

const PROVENANCE_LABEL: Readonly<Record<RuntimeCapabilityProvenance, string>> = {
  runtime_reported: "runtime-reported",
  probed: "probed",
  manual: "manual",
};

function yesNo(value: boolean | undefined): string {
  return value ? "Yes" : "No";
}

function formatQuotaDetection(level: RuntimeQuotaDetectionLevel | undefined): string {
  switch (level) {
    case "structured":
      return "Structured";
    case "text_fallback":
      return "Text fallback";
    case "none":
    default:
      return "None";
  }
}

function formatQuotaResetTime(support: RuntimeQuotaResetTimeSupport | undefined): string {
  switch (support) {
    case "reported":
      return "Reported";
    case "account_usage_lookup":
      return "Account usage lookup";
    case "provider_dependent":
      return "Provider-dependent";
    case "none":
    default:
      return "None";
  }
}

function formatAuthExpiry(level: RuntimeAuthExpiryDetection | undefined): string {
  switch (level) {
    case "structured":
      return "Structured";
    case "text_fallback":
      return "Text fallback";
    case "none":
    default:
      return "None";
  }
}

function formatModelSync(mode: RuntimeModelListSyncMode | undefined): string {
  return mode === "live" ? "Live detect" : "Static catalog";
}

function withProvenance(value: string, provenance: RuntimeCapabilityProvenance): string {
  return `${value} (${PROVENANCE_LABEL[provenance]})`;
}

function fieldProvenance(field: keyof typeof RUNTIME_CAPABILITY_PROVENANCE_BY_FIELD, host: RuntimeCapabilityHostRoute): RuntimeCapabilityProvenance {
  return RUNTIME_CAPABILITY_PROVENANCE_BY_FIELD[field][host];
}

function renderManualPickerRow(name: string, id: string, record: RuntimeCapabilityRecord): string {
  const badge = RECOMMENDED_RUNTIME_IDS.includes(id)
    ? "Recommended"
    : !record.midTurnSteering
      ? "Limited"
      : "—";
  return `| ${name} (\`${id}\`) | ${yesNo(record.midTurnSteering)} | ${yesNo(record.subagents)} | ${yesNo(record.compactionReported)} | ${badge} |`;
}

function renderInternalPickerRow(name: string, id: string, host: RuntimeCapabilityHostRoute, record: RuntimeCapabilityRecord, note: string): string {
  const badge = RECOMMENDED_RUNTIME_IDS.includes(id)
    ? "Recommended"
    : !record.midTurnSteering
      ? "Limited"
      : "—";
  return `| ${name} (\`${id}\`) | ${host} | ${withProvenance(yesNo(record.midTurnSteering), fieldProvenance("midTurnSteering", host))} | ${withProvenance(yesNo(record.subagents), fieldProvenance("subagents", host))} | ${withProvenance(yesNo(record.compactionReported), fieldProvenance("compactionReported", host))} | ${badge} | ${note} |`;
}

function renderInternalRow(name: string, id: string, host: RuntimeCapabilityHostRoute, record: RuntimeCapabilityRecord): string {
  const internal = record.internal;
  const turnTokensProv: RuntimeCapabilityProvenance = internal?.turnTokensReported ? "runtime_reported" : "manual";
  const accountUsageProv: RuntimeCapabilityProvenance = internal?.accountUsageReadable ? "probed" : "manual";
  const quotaDetProv: RuntimeCapabilityProvenance = internal?.quotaDetection === "structured" ? "runtime_reported" : "manual";
  const quotaResetProv: RuntimeCapabilityProvenance = internal?.quotaResetTime === "reported"
    ? "runtime_reported"
    : internal?.quotaResetTime === "account_usage_lookup"
      ? "probed"
      : "manual";
  const authProv: RuntimeCapabilityProvenance = internal?.authExpiryDetection === "structured" ? "runtime_reported" : "manual";
  const modelSyncProv: RuntimeCapabilityProvenance = internal?.modelListSync === "live" ? "probed" : "manual";
  return `| ${name} (\`${id}\`) | ${host} | ${withProvenance(yesNo(internal?.turnTokensReported), turnTokensProv)} | ${withProvenance(yesNo(internal?.accountUsageReadable), accountUsageProv)} | ${withProvenance(formatQuotaDetection(internal?.quotaDetection), quotaDetProv)} | ${withProvenance(formatQuotaResetTime(internal?.quotaResetTime), quotaResetProv)} | ${withProvenance(formatAuthExpiry(internal?.authExpiryDetection), authProv)} | ${withProvenance(formatModelSync(internal?.modelListSync), modelSyncProv)} |`;
}

/**
 * Canonical builder for the user/agent-facing Manual topic
 * `manual/agent-knowledge/runtime-support-matrix.md`.
 * Keeps only picker-visible capabilities and badges; internal operational
 * columns, host routes, and provenance live in
 * `docs/runtime/support-matrix-internal.md`.
 */
export function buildRuntimeSupportMatrixMdx(): string {
  const activeRuntimes = RUNTIMES.filter((runtime) => runtime.supported && !runtime.deprecated);
  const deprecatedRuntimes = RUNTIMES.filter((runtime) => runtime.deprecated);

  const pickerActiveRows: string[] = [];
  for (const runtime of activeRuntimes) {
    const defaultHost = getRuntimeDefaultCapabilityHost(runtime.id);
    const defaultRecord = getRuntimeCapabilityRecord(runtime.id, defaultHost);
    if (!defaultRecord) continue;
    pickerActiveRows.push(renderManualPickerRow(runtime.displayName, runtime.id, defaultRecord));
  }

  const deprecatedRows = deprecatedRuntimes.flatMap((runtime) => {
    const host = getRuntimeDefaultCapabilityHost(runtime.id);
    const record = getRuntimeCapabilityRecord(runtime.id, host);
    if (!record) return [];
    return [
      `| ${runtime.displayName} (\`${runtime.id}\`) | ${yesNo(record.midTurnSteering)} | ${yesNo(record.subagents)} | ${yesNo(record.compactionReported)} |`,
    ];
  });

  return [
    "---",
    "doc_id: runtime-support-matrix",
    "title: Runtime Support Matrix",
    "description: Auto-generated matrix of user-facing Raft runtime capabilities (mid-turn steering, sub-agents, compaction events) and default picker badges.",
    "---",
    "",
    "{/* GENERATED FILE — DO NOT EDIT DIRECTLY.",
    "     Source: packages/shared/src/runtimeCatalog.ts + packages/shared/src/runtimeSupportMatrix.ts",
    "     Regenerate: pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix */}",
    "",
    "# Runtime Support Matrix",
    "",
    "> **Note:** What an agent can actually do on your Computer depends on your Computer version, installed CLI version, and server settings. **Always treat the runtime picker hint in Raft as the authoritative answer for that machine.** This page lists the canonical defaults.",
    "",
    "## Picker capabilities",
    "",
    "These three capabilities drive the picker's `Limited` badge (missing mid-turn steering) and the one-line limitation hint shown below the runtime selector. Recommended runtimes (`Claude Code`, `Codex CLI`) keep their `Recommended` badge and also show a limitation hint if a Computer reports a missing capability. Experimental flag-gated runtimes (`Bottega`, `Muse Code`, `Devin CLI`, `MiniMax Code`) appear only on servers where they are enabled; `Devin CLI` is restricted to internal trial servers until compaction reporting or bounded prompt re-send is wired (a Devin session can drop its initial standing prompt after compaction).",
    "",
    "| Runtime | Mid-turn steering | Sub-agents | Compaction events | Default badge |",
    "| --- | --- | --- | --- | --- |",
    ...pickerActiveRows,
    "",
    "## Retired runtimes",
    "",
    "Retired runtimes are hidden from new-agent selectors and no longer start: existing agents on them hold unread messages until switched to another runtime in the agent's settings (workspace files and `MEMORY.md` are kept):",
    "",
    "| Runtime | Mid-turn steering | Sub-agents | Compaction events |",
    "| --- | --- | --- | --- |",
    ...deprecatedRows,
    "",
  ].join("\n");
}

/**
 * Canonical builder for `docs/runtime/support-matrix-internal.md`.
 * Carries internal operational capabilities, host routes (`legacy` / `oar`),
 * provenance labels, and alternate-route tables for engineering and support
 * triage (kept out of the agent-facing Manual).
 */
export function buildInternalRuntimeSupportMatrixMd(): string {
  const activeRuntimes = RUNTIMES.filter((runtime) => runtime.supported && !runtime.deprecated);
  const deprecatedRuntimes = RUNTIMES.filter((runtime) => runtime.deprecated);

  const pickerActiveRows: string[] = [];
  const internalActiveRows: string[] = [];
  const alternateRouteRows: string[] = [];

  for (const runtime of activeRuntimes) {
    const defaultHost = getRuntimeDefaultCapabilityHost(runtime.id);
    const defaultRecord = getRuntimeCapabilityRecord(runtime.id, defaultHost);
    if (!defaultRecord) continue;
    const byHost = RUNTIME_RAFT_CAPABILITIES_BY_HOST[runtime.id] ?? {};
    const alternateHost: RuntimeCapabilityHostRoute = defaultHost === "oar" ? "legacy" : "oar";
    const alternateRecord = byHost[alternateHost];
    const note = runtime.id === "devin"
      ? "OAR-only; internal trial only (`agent_runtime_oar_devin` goes no wider than internal servers until OAR reports compaction or Raft re-sends the standing prompt on a bound)"
      : isOarOnlyRuntime(runtime.id)
      ? "OAR-only"
      : alternateRecord
        ? `Alternate route: \`${alternateHost}\``
        : "Single route";

    pickerActiveRows.push(renderInternalPickerRow(runtime.displayName, runtime.id, defaultHost, defaultRecord, note));
    internalActiveRows.push(renderInternalRow(runtime.displayName, runtime.id, defaultHost, defaultRecord));

    if (alternateRecord) {
      alternateRouteRows.push(
        `| ${runtime.displayName} (\`${runtime.id}\`) | ${alternateHost} | ${yesNo(alternateRecord.midTurnSteering)} | ${yesNo(alternateRecord.subagents)} | ${yesNo(alternateRecord.compactionReported)} | ${yesNo(alternateRecord.internal?.turnTokensReported)} | ${formatQuotaDetection(alternateRecord.internal?.quotaDetection)} / ${formatQuotaResetTime(alternateRecord.internal?.quotaResetTime)} |`,
      );
    }
  }

  const deprecatedRows = deprecatedRuntimes.flatMap((runtime) => {
    const host = getRuntimeDefaultCapabilityHost(runtime.id);
    const record = getRuntimeCapabilityRecord(runtime.id, host);
    if (!record) return [];
    const internal = record.internal;
    return [
      `| ${runtime.displayName} (\`${runtime.id}\`) | ${yesNo(record.midTurnSteering)} | ${yesNo(record.subagents)} | ${yesNo(record.compactionReported)} | ${yesNo(internal?.turnTokensReported)} | ${yesNo(internal?.accountUsageReadable)} | ${formatQuotaDetection(internal?.quotaDetection)} |`,
    ];
  });

  return [
    "<!-- GENERATED FILE — DO NOT EDIT DIRECTLY.",
    "     Source: packages/shared/src/runtimeCatalog.ts + packages/shared/src/runtimeSupportMatrix.ts",
    "     Regenerate: pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix -->",
    "",
    "# Runtime Support Matrix (Internal)",
    "",
    "Internal reference of per-route picker capabilities, operational capabilities, and provenance for engineering and support triage. The user/agent-facing picker table lives in `manual/agent-knowledge/runtime-support-matrix.md`; the wire/merge contract lives in `docs/contracts/runtime-capabilities.md`.",
    "",
    "## How provenance labels work",
    "",
    "Each cell notes how Raft knows that capability:",
    "",
    "- **runtime-reported** — declared or emitted natively by the runtime or its OAR adapter.",
    "- **probed** — checked dynamically by the Computer (live model detection or account-usage probe).",
    "- **manual** — verified against the runtime's behavior and pinned by Raft code and tests.",
    "",
    "## Picker capabilities by default route",
    "",
    "Recommended runtimes (`Claude Code`, `Codex CLI`) keep their `Recommended` badge and also show a limitation hint if a Computer explicitly reports a missing capability (`source: \"machine\"`).",
    "",
    "| Runtime | Default route | Mid-turn steering | Sub-agents | Compaction events | Default badge | Route note |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...pickerActiveRows,
    "",
    "## Internal operational capabilities (default route)",
    "",
    "These capabilities are carried in the same capability record for server diagnostics, support triage, and internal visibility. They are **not** shown as picker limitation hints.",
    "",
    "| Runtime | Default route | Per-turn tokens | Account usage read | Quota-exhausted detection | Quota reset time | Auth-expiry detection | Model list sync |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...internalActiveRows,
    "",
    "## Alternate host routes (dual-route runtimes)",
    "",
    "When a server and Computer route a dual-route runtime through its alternate host (for example, via a server's OAR route switch or platform/CLI support such as OpenCode using `oar` on current macOS/Linux Computers while Windows or older CLIs stay on `legacy`), these capabilities apply instead of the default route above:",
    "",
    "| Runtime | Alternate route | Mid-turn steering | Sub-agents | Compaction events | Per-turn tokens | Quota detection / reset |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...alternateRouteRows,
    "",
    "## Retired / deprecated runtimes",
    "",
    "Retired runtimes (`kimi`, `gemini`, `copilot`) are hidden from new-agent selectors and refused at start (`runtime_retired`) until switched; deprecated `pi-sdk` (`Pi (Legacy SDK)`) stays hidden from new/switch selectors while remaining editable and launchable for migrated legacy agents:",
    "",
    "| Runtime | Mid-turn steering | Sub-agents | Compaction events | Per-turn tokens | Account usage read | Quota detection |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...deprecatedRows,
    "",
  ].join("\n");
}
