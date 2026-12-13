import { useIntl } from "react-intl";
import AppBanner from "../ui/Banner";
import { useServiceNoticeStore } from "../../store/serviceNotice";
import type { ServiceNoticeKind } from "../../store/serviceNotice";
import type { MessageId } from "../../i18n/messages";

// The app-wide service notice (store/serviceNotice.ts): while the server
// answers `503 primary_unavailable` (#proj-deploy:#50), a warning at the top of
// every screen that Raft is recovering and what was typed is kept. One message
// per kind, so the next notice (read-only while degraded) is one more entry.
//
// Raft DS › Banner, warning: a problem, not a consequence. Not dismissible:
// it goes by itself when the server answers again. It floats over the top of
// the page (below the safe area) rather than pushing it down, so nothing on a
// phone moves when it comes and goes; it has no control of its own, so taps
// go through it to what is under it. The live region is always mounted and
// polite, so screen readers announce the notice when it is filled, without
// interrupting.
const NOTICE_MESSAGE: Record<ServiceNoticeKind, MessageId> = {
  primary_unavailable: "app.serviceNotice.primaryUnavailable",
};

const NOTICE_PLACE =
  "pointer-events-none fixed left-1/2 top-[calc(env(safe-area-inset-top,0px)+0.75rem)] z-app w-[min(calc(100%-24px),560px)] -translate-x-1/2";

export function ServiceNoticeBanner() {
  const kind = useServiceNoticeStore((state) => state.kind);
  return <ServiceNoticeRegion kind={kind} />;
}

/** The live region and, while there is one, the notice: what the banner renders for `kind`. */
export function ServiceNoticeRegion({ kind }: { kind: ServiceNoticeKind | null }) {
  const { formatMessage } = useIntl();
  return (
    <div role="status" aria-live="polite" className={NOTICE_PLACE} data-testid="service-notice-place">
      {kind ? (
        <AppBanner
          intent="warning"
          density="sm"
          withIcon
          live={false}
          title={formatMessage({ id: NOTICE_MESSAGE[kind] })}
          className="shadow-float"
          data-testid="service-notice"
          data-notice={kind}
        />
      ) : null}
    </div>
  );
}
