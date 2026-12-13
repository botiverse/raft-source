import { DescriptionDetails, DescriptionItem, DescriptionList, DescriptionTerm, Text, helperText } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import { ConnectedAppEditorSection } from "./ConnectedAppEditorSection";
import type { LinkPreviewRegistration } from "./ownServerCardButtons";

/**
 * Cards and links › Link previews of an App built here (v33 E2 app-ff-cards, #wg-apps-ux:#42 build-13): the domain
 * its previews are for and the paths under it, as the App registered them (GET .../action-endpoint, slock #17622).
 * Read-only, so facts (a description list), not fields: only the App's own registration changes them (no Add path
 * or remove here until the server takes an edit). A server older than #17622 sends no paths: the domain alone. The
 * registration's additional origins (#proj-apps:#159) follow its origin, each proven alike; `paths` apply on each.
 */
export function OwnAppLinkPreviewsSection({ registration }: { registration: LinkPreviewRegistration }) {
  const { formatMessage } = useIntl();
  const { origin, additionalOrigins, paths } = registration;
  const origins = [origin, ...additionalOrigins];
  return (
    <ConnectedAppEditorSection sectionId="link-previews" title={formatMessage({ id: "settings.connectedApps.linkPreviews.title" })}>
      <DescriptionList direction="vertical" className="grid gap-4">
        <DescriptionItem>
          <DescriptionTerm>{formatMessage({ id: "settings.connectedApps.linkPreviews.domain" }, { count: origins.length })}</DescriptionTerm>
          <DescriptionDetails className="grid gap-1">
            {origins.map((each, index) => (
              <Text.Mono key={each} size="code" render={<p />} className="break-all" data-testid={index === 0 ? "own-app-link-preview-domain" : "own-app-link-preview-additional-domain"}>{each}</Text.Mono>
            ))}
            <Text.Sans size="caption" variant="muted" render={<p />}>
              {helperText(formatMessage({ id: "settings.connectedApps.linkPreviews.domainHint" }), { why: "consequence", about: "link preview domain" })}
            </Text.Sans>
          </DescriptionDetails>
        </DescriptionItem>
        {paths.length > 0 ? (
          <DescriptionItem>
            <DescriptionTerm>{formatMessage({ id: "settings.connectedApps.linkPreviews.paths" })}</DescriptionTerm>
            <DescriptionDetails className="grid gap-1">
              <ul className="stack-y-1" data-testid="own-app-link-preview-paths">
                {paths.map((path, index) => (
                  // A static list in the App's order (the registration doesn't promise unique paths).
                  // oxlint-disable-next-line react/no-array-index-key
                  <li key={index}>
                    <Text.Mono size="code" render={<span />} className="break-all">{path}</Text.Mono>
                  </li>
                ))}
              </ul>
              <Text.Sans size="caption" variant="muted" render={<p />}>
                {helperText(formatMessage({ id: "settings.connectedApps.linkPreviews.pathsHint" }), { why: "consequence", about: "link preview paths" })}
              </Text.Sans>
            </DescriptionDetails>
          </DescriptionItem>
        ) : null}
      </DescriptionList>
    </ConnectedAppEditorSection>
  );
}
