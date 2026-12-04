// Where this copy of Raft Desktop was downloaded from (#proj-analytics:#52;
// fields by Nova, 2026-11-22). Main reads it once (apps/desktop
// main/installSource.ts); here it goes two ways:
//  - signed out: its values become the sign-up campaign (signupCampaign.ts), so
//    `account_created` says which link brought the install;
//  - inside a server: one `app_install_source_read`, the count of installs the
//    reads are compared with. Told again until the server takes it.

import { useEffect } from "react";
import type { DesktopInstallSource, ProductEventProperties } from "@botiverse/raft-shared";
import { useAuthStore } from "../store/authStore";
import { useServerStore } from "../store/serverStore";
import { getDesktopBridge } from "../utils/desktopBridge";
import { rememberSignupCampaign, validCampaign } from "./signupCampaign";
import { flushProductEvents, trackEvent } from "./track";

// One event per page load however often a server is opened: ingest drops a repeat.
let eventUuid: string | null = null;

/** Raft Desktop's entry calls this once at boot. */
export async function startDesktopInstallCampaign(): Promise<void> {
  const bridge = getDesktopBridge()?.installSource;
  if (!bridge) return;
  const signedIn = () => useAuthStore.getState().user !== null;
  if (!signedIn()) {
    const source = await bridge.get().catch(() => null);
    if (source?.signup && !signedIn()) rememberSignupCampaign(campaignSearch(source));
  }
  if (signedIn()) return bridge.signedIn();
  const unsubscribe = useAuthStore.subscribe((state) => {
    if (!state.user) return;
    unsubscribe();
    bridge.signedIn();
  });
}

function campaignSearch(source: DesktopInstallSource): string {
  const params = new URLSearchParams();
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "ref_domain"] as const) {
    const value = source[key];
    if (value) params.set(key, value);
  }
  return params.toString();
}

/** The event's properties: the campaign values that pass the registry's rules, and nothing else of the link. */
export function installSourceEvent(source: DesktopInstallSource): ProductEventProperties<"app_install_source_read"> {
  return {
    os: source.os,
    store: source.store,
    fresh_install: source.fresh_install,
    ...(source.reason && { reason: source.reason }),
    ...validCampaign((key) => source[key === "referrer_domain" ? "ref_domain" : key]),
  };
}

/** Mounted once inside a server (MainLayout): off the desktop, nothing happens. */
export function useDesktopInstallSourceReporting(): void {
  const serverId = useServerStore((s) => s.current?.id);
  useEffect(() => {
    const bridge = getDesktopBridge()?.installSource;
    if (!serverId || !bridge) return;
    let alive = true;
    void bridge.get().then((source) => {
      if (!alive || !source) return;
      trackEvent("app_install_source_read", installSourceEvent(source), {
        serverId,
        uuid: (eventUuid ??= crypto.randomUUID()),
        onDelivery: (delivered) => { if (delivered) bridge.reported(); },
      });
      void flushProductEvents();
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [serverId]);
}
