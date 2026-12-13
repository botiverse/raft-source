import { Button } from "@botiverse/raft-ui";
import { useCallback } from "react";
import { useIntl } from "react-intl";
import { Link } from "react-router-dom";
import Banner from "../../../ui/Banner";
import { mcpModelAccountsPath } from "./mcpLegacyWriteRetired";

/**
 * Where a chat card's older account picker was, while the account model is on: the picker made the older writes
 * (an Agent's grant, a pin), retired now, so the card says where accounts are given instead, with a way there.
 *
 * Seam for spec §5 (out of scope in #wg-apps-ux:#61): the account-request card (PR A) replaces this in place.
 */
export function McpModelCardSeam({ appId }: { appId: string }) {
  const { formatMessage } = useIntl();
  const to = mcpModelAccountsPath(appId);
  const renderLink = useCallback((props: object) => <Link {...props} to={to} />, [to]);
  return (
    <Banner
      intent="info"
      density="sm"
      live={false}
      data-testid="mcp-model-card-seam"
      actions={(
        <Button render={renderLink} nativeButton={false} role="link" variant="outline" size="md">
          {formatMessage({ id: "mcpModel.legacyRetiredOpen" })}
        </Button>
      )}
    >
      {formatMessage({ id: "mcpModel.legacyRetired" })}
    </Banner>
  );
}
