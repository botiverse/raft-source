import { Button } from "@botiverse/raft-ui";
import { useIntl } from "react-intl";
import type { DetailNotice } from "../../../features/apps/connected-apps/ConnectedAppDetail";
import type { MessageId } from "../../../i18n/messages";
import { suggestedAppName } from "./mcpAppApi";
import type { McpAppView, McpSuggestionOffer } from "./mcpAppApi";

/** The words for what "Use its details" fills in, in the order they are listed. */
const FIELD_MESSAGE_ID = {
  name: "settings.mcpApp.suggestion.fieldName",
  description: "settings.mcpApp.suggestion.fieldDescription",
  homepageUrl: "settings.mcpApp.suggestion.fieldWebsite",
  icon: "settings.mcpApp.suggestion.fieldIcon",
} as const satisfies Record<string, MessageId>;

/**
 * What the App's server says about itself (list-02; Kirby, #wg-apps-ux:#53), as the details' notice under the head
 * (the panel's PanelNotice, its button on the first line; the dialog's Banner): "The server calls itself {name}.",
 * then what Use its details fills in ("Fills in the name, description and icon.": only what the manager hasn't set,
 * `mcpSuggestionOffer`). Undefined when there is nothing to offer. The name is the server's own words, as text.
 */
export function useMcpAppSuggestionNotice({ view, offer, applying, onApply }: {
  view: McpAppView | null;
  offer: McpSuggestionOffer | null;
  applying: boolean;
  onApply: () => void;
}): DetailNotice | undefined {
  const { formatMessage, formatList } = useIntl();
  const name = suggestedAppName(view?.server.suggested);
  if (!view || !offer || !name) return undefined;
  const fields = (Object.keys(FIELD_MESSAGE_ID) as Array<keyof typeof FIELD_MESSAGE_ID>)
    .filter((field) => (field === "icon" ? offer.icon : offer[field] !== undefined))
    .map((field) => formatMessage({ id: FIELD_MESSAGE_ID[field] }));
  const title = formatMessage({ id: "settings.mcpApp.suggestion.callsItself" }, { name });
  const body = formatMessage({ id: "settings.mcpApp.suggestion.fills" }, { fields: formatList(fields, { type: "conjunction" }) });
  return {
    title,
    body,
    text: (
      <>
        <span className="block">{title}</span>
        <span className="block font-normal" data-testid="mcp-app-suggestion-fills">{body}</span>
      </>
    ),
    why: "consequence",
    about: "server details",
    testId: "mcp-app-suggestion",
    action: (
      <Button
        type="button"
        variant="outline"
        size="md"
        onClick={onApply}
        loading={applying}
        loadingLabel={formatMessage({ id: "settings.common.saving" })}
        data-testid="mcp-app-suggestion-apply"
      >
        {formatMessage({ id: "settings.mcpApp.suggestion.useDetails" })}
      </Button>
    ),
  };
}
