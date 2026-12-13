import { Badge, Button } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import { useStatusRecheck } from "../../../hooks/useStatusRecheck";
import type { SsoDomainView } from "./ssoApi";
import { SsoCopyValue } from "./SsoCopyValue";

/**
 * One of the Server's email domains: whether DNS proves it now and, until it
 * is verified, what the last check found and the TXT record to publish.
 *
 * #triage:#587 site 2: an unverified domain is checked by the page (when the
 * row appears, which includes right after adding it, and when the person
 * comes back to the tab), so there is no Verify button to press; "Check
 * again" stays on the status line as a fallback. DNS changes take minutes to
 * hours, so it does not poll. A verified domain has no button: the server
 * re-checks it daily and a lapse shows the same warning line.
 */
export function SsoDomainRow({ domain, canManage, onVerify, onRequestRemove }: {
  domain: SsoDomainView;
  canManage: boolean;
  /** Runs the check; a failed manual one is reported by the caller. */
  onVerify: (domain: SsoDomainView, manual: boolean) => Promise<void>;
  onRequestRemove: (domain: SsoDomainView) => void;
}) {
  const { formatMessage } = useIntl();
  const handleRemove = useCallback(() => onRequestRemove(domain), [domain, onRequestRemove]);
  const check = useCallback((manual: boolean) => onVerify(domain, manual), [domain, onVerify]);
  const autoCheck = canManage && !domain.verified;
  const { checking, recheck } = useStatusRecheck({ check, waiting: false, initial: autoCheck, enabled: autoCheck });

  // What the last check found when it did not find the record.
  const status = domain.lastCheckResult === "absent"
    ? formatMessage({ id: "settings.sso.domainCheckAbsent" })
    : domain.lastCheckResult === "lookup_failed"
      ? formatMessage({ id: "settings.sso.domainCheckLookupFailed" })
      : !domain.verified && !domain.lastCheckedAt
        ? formatMessage({ id: "settings.sso.domainNeverChecked" })
        : null;
  const warning = domain.lastCheckResult === "absent" || domain.lastCheckResult === "lookup_failed";

  return (
    <div className="stack-y-3 py-3" data-testid={`sso-domain-${domain.domain}`}>
      {/* Remove stays at the row's end on every width: the domain, its badge and its status wrap inside the
          rest of the row instead of pushing Remove under them (one place on every row; Kirby, #triage:#710). */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-subhead font-semibold text-foreground break-all">{domain.domain}</span>
            {/* A live region that stays mounted, so the change to Verified is announced. */}
            <span aria-live="polite">
              {domain.verified ? (
                <Badge appearance="soft" variant="success">{formatMessage({ id: "settings.sso.domainVerified" })}</Badge>
              ) : (
                <Badge appearance="soft" variant="warning">{formatMessage({ id: "settings.sso.domainUnverified" })}</Badge>
              )}
            </span>
          </div>
          {status || (canManage && !domain.verified) ? (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {status ? <p className={warning ? "text-footnote text-warning-strong" : "text-footnote text-foreground-muted"}>{status}</p> : null}
              {canManage && !domain.verified ? (
                <Button size="compact" variant="outline" type="button" onClick={recheck} loading={checking}
                  loadingLabel={formatMessage({ id: "statusLine.checking" })}
                  data-testid={`sso-domain-verify-${domain.domain}`}>
                  {formatMessage({ id: domain.lastCheckResult === "lookup_failed" ? "statusLine.retry" : "statusLine.recheck" })}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {canManage && (
          <Button
            variant="ghost" size="md"
            type="button"
            className="shrink-0"
            onClick={handleRemove}
            data-testid={`sso-domain-remove-${domain.domain}`}
          >
            {formatMessage({ id: "settings.sso.domainRemove" })}
          </Button>
        )}
      </div>
      {!domain.verified && (
        <div className="stack-y-3 rounded-container border border-line-hairline bg-layer-canvas p-3">
          <p className="text-footnote text-foreground-muted">
            {formatMessage({ id: "settings.sso.domainRecordInstructions" }, { type: domain.record.type })}
          </p>
          <SsoCopyValue label={formatMessage({ id: "settings.sso.domainRecordName" })} value={domain.record.name} />
          <SsoCopyValue label={formatMessage({ id: "settings.sso.domainRecordValue" })} value={domain.record.value} />
        </div>
      )}
    </div>
  );
}
