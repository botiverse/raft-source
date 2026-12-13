import { ListRow, ListRowBody, ListRowDescription, ListRowGroup, ListRowTitle, Switch } from "@botiverse/raft-ui";
import { useCallback, useId, useState } from "react";
import { useIntl } from "react-intl";
import { putMcpModelMembersCanConnect } from "./mcpAccountModelApi";
import { MCP_MODEL_GROUP_CLASS } from "./mcpAccountModelView";

/**
 * 「成员可以连接自己的账号」 for one App, for App managers (the caller shows it per the server's `can.manageExclusions`).
 * Applies at once; a refusal puts the switch back and says so.
 */
export function McpModelMembersCanConnectRow({
  appId,
  value,
  onSaved,
}: {
  appId: string;
  value: boolean;
  onSaved: () => Promise<void> | void;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const [pending, setPending] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const shown = pending ?? value;

  const handleChange = useCallback(async (next: boolean) => {
    setPending(next);
    setFailed(false);
    try {
      await putMcpModelMembersCanConnect(appId, next);
      await onSaved();
    } catch {
      setFailed(true);
    } finally {
      setPending(null);
    }
  }, [appId, onSaved]);

  return (
    <ListRowGroup className={MCP_MODEL_GROUP_CLASS} data-testid="mcp-model-members-can-connect">
      <ListRow variant="plain" interactive={false}>
        <ListRowBody>
          <ListRowTitle id={titleId}>{formatMessage({ id: "mcpModel.membersCanConnect.title" })}</ListRowTitle>
          <ListRowDescription wrap>
            {formatMessage({ id: "mcpModel.membersCanConnect.hint" })}
          </ListRowDescription>
          {failed ? (
            <ListRowDescription wrap className="text-danger-strong" role="alert" data-testid="mcp-model-members-can-connect-failed">
              {formatMessage({ id: "mcpModel.saveFailed" })}
            </ListRowDescription>
          ) : null}
        </ListRowBody>
        <Switch
          checked={shown}
          disabled={pending !== null}
          onCheckedChange={handleChange}
          aria-labelledby={titleId}
          data-testid="mcp-model-members-can-connect-switch"
        />
      </ListRow>
    </ListRowGroup>
  );
}
