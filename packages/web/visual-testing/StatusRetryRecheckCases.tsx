import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import api from "../src/api/client";
import { AppSetupPanel } from "../src/components/integrations/AppSetup";
import { MachineInfoSection } from "../src/features/computer/MachineInfoSection";
import { SsoDomainRow } from "../src/features/settings/sso/SsoDomainRow";
import type { SsoDomainView } from "../src/features/settings/sso/ssoApi";
import AppSumoRedemptionPage from "../src/pages/AppSumoRedemptionPage";
import { useAuthStore } from "../src/store/authStore";
import type { Machine } from "../src/store/machineStore";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// "Retry" and "Recheck" beside a status, as they are before the fix (Kirby,
// UI audit #710 group F, item 15): each a ghost Button on the status's line.
//   1. a Computer's Info section whose runtime detection is incomplete and
//      whose rescan failed: the warning, then Retry
//   2. Settings › SSO: an unverified domain the viewer can manage whose last
//      check found no record (Recheck), and one whose DNS lookup failed (Retry)
//   3. an App's setup card: setup pending (the Badge, then Recheck), and the
//      setup state that could not be read (Retry)
//   4. the AppSumo redemption page: the license still being verified (spinner
//      line, then Recheck), and the read that failed (a Banner with Retry)
// Narrow (390px) and wide (1280px) twins.

export const STATUS_RETRY_RECHECK_CASE_IDS = [
  "components.status-actions.retry-recheck.narrow",
  "components.status-actions.retry-recheck.wide",
] as const;

const SERVER_ID = fixtureData.server.id;
const VIEWER = fixtureData.humans.owner;
const AT = "2026-03-02T09:00:00.000Z";

type InfoProps = ComponentProps<typeof MachineInfoSection>;

const MACHINE = {
  id: "visual-retry-elm", name: "elm-studio", description: null, status: "online", statusVersion: 1, apiKeyPrefix: null,
  runtimes: ["claude", "codex"], hostname: "elm-studio.local", os: "darwin", isComputer: true, computerVersion: "1.40.0",
  createdAt: AT, creator: { id: VIEWER.id, name: VIEWER.name, displayName: VIEWER.displayName, avatarUrl: null },
  userId: VIEWER.id, controlledByCurrentUser: true, computerAttachedByCurrentUser: true,
} as unknown as Machine;

const DETECTION: NonNullable<InfoProps["runtimeDetection"]> = { status: "incomplete", unfinishedRuntimes: ["gemini"], reason: "deadline" };
const VERSION_CURRENT: InfoProps["computerVersionFact"] = { kind: "current" };
const NO_VERSION_TIER = { kind: "none" } as InfoProps["versionTier"];
/** The rescan was sent and no answer came. */
const RESCAN_FAILED: InfoProps["rescanState"] = { status: "failed", error: "no_result" };

function domain(name: string, lastCheckResult: SsoDomainView["lastCheckResult"]): SsoDomainView {
  return {
    id: `visual-sso-${name}`, domain: name, verified: false, verifiedAt: null, lastCheckedAt: AT, lastCheckResult,
    record: { type: "TXT", name: `_raft-verify.${name}`, value: `raft-domain-verification=${name.replace(/\W/g, "")}7f3a9c` },
  };
}

const ABSENT = domain("hands.build", "absent");
const LOOKUP_FAILED = domain("elm-studio.dev", "lookup_failed");

const SETUP_PENDING_CLIENT = "visual-setup-pending";
const SETUP_ERROR_CLIENT = "visual-setup-error";

function refused(status = 500): never {
  throw { response: { status, data: { error: "unavailable" } } };
}

function prime() {
  useServerStore.setState({ current: { id: SERVER_ID, slug: fixtureData.server.slug, name: fixtureData.server.name, role: "owner" }, servers: [], members: [] } as never);
  useAuthStore.setState({ user: { id: VIEWER.id, name: VIEWER.name, displayName: VIEWER.displayName, email: VIEWER.email } } as never);
  // The AppSumo page asks /appsumo/redemption once per page: the first (the
  // page drawn first) hears "pending", every later read fails, so the second
  // page shows its failed Banner and the first keeps "pending" (a failed
  // automatic check keeps what is shown).
  let redemptionReads = 0;
  api.get = (async (url: string) => {
    if (url === "/appsumo/redemption") {
      redemptionReads += 1;
      if (redemptionReads === 1) return { data: { status: "pending" } };
      refused(503);
    }
    if (url === `/integrations/clients/${SETUP_PENDING_CLIENT}/setup`) {
      return { data: { status: "pending", url: "https://hands.build/setup", description: "Connect your GitHub organization. Until it is connected, Hands can't open pull requests.", revision: 1, completedAt: null, canConfigure: true } };
    }
    if (url === `/integrations/clients/${SETUP_ERROR_CLIENT}/setup`) refused();
    // Anything else (the runtime catalog, the Computer's handover) keeps its fallback.
    return refused(404);
  }) as typeof api.get;
}

async function settled() {}
function noop() {}

function Caption({ children }: { children: ReactNode }) {
  return <p className="text-caption text-foreground">{children}</p>;
}

/** The AppSumo page in a window-sized box (the page fills its window). */
function AppSumoFrame() {
  return (
    <div className="flex h-[440px] flex-col overflow-hidden rounded-container border border-line-hairline">
      <AppSumoRedemptionPage />
    </div>
  );
}

export function StatusRetryRecheckCase({ caseId }: { caseId: string }) {
  useState(() => {
    prime();
    return true;
  });
  return (
    <main className="min-h-screen bg-layer-canvas font-display text-foreground">
      <section data-visual-case={caseId} className="flex w-full flex-col gap-3 px-5 py-4">
        <Caption>Computer › Info: runtime detection, rescan failed</Caption>
        <div className="-mx-5 max-w-[720px] border-y border-line-hairline">
          <MachineInfoSection
            machine={MACHINE}
            computerVersionFact={VERSION_CURRENT}
            releaseNotesForUpdate={null}
            versionTier={NO_VERSION_TIER}
            canManageMachines
            runtimeDetection={DETECTION}
            canRescanRuntimes
            rescanState={RESCAN_FAILED}
            onRescanRuntimes={noop}
            serverId={SERVER_ID}
            canViewRuntimeAccountUsage={false}
            runtimeChipsUpgradeAction={null}
            createdDate="Mar 2, 2026"
            openProfile={noop as InfoProps["openProfile"]}
          />
        </div>
        <Caption>Settings › SSO: unverified domains (no record found; lookup failed)</Caption>
        <div className="flex max-w-[720px] flex-col rule-y rule-line-hairline">
          <SsoDomainRow domain={ABSENT} canManage onVerify={settled} onRequestRemove={noop} />
          <SsoDomainRow domain={LOOKUP_FAILED} canManage onVerify={settled} onRequestRemove={noop} />
        </div>
        <Caption>App setup card: pending</Caption>
        <div className="max-w-[480px]">
          <AppSetupPanel clientId={SETUP_PENDING_CLIENT} serverId={SERVER_ID} />
        </div>
        <Caption>App setup card: could not be read</Caption>
        <div className="max-w-[480px]">
          <AppSetupPanel clientId={SETUP_ERROR_CLIENT} serverId={SERVER_ID} />
        </div>
        <Caption>AppSumo redemption: license still being verified</Caption>
        <AppSumoFrame />
        <Caption>AppSumo redemption: the read failed</Caption>
        <AppSumoFrame />
      </section>
    </main>
  );
}
