import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, Text } from "@botiverse/raft-ui";
import type { HelperText } from "@botiverse/raft-ui";
import { ChoiceList } from "@botiverse/raft-ui/wip";
import type { ChoiceListItem } from "@botiverse/raft-ui/wip";
import { useCallback, useId, useState } from "react";
import { useIntl } from "react-intl";
import Banner from "../../../ui/Banner";
import { DialogActions, DialogCommit, NarrowDialogContent } from "../../../ui/NarrowDialog";

/**
 * Which Agents, as a raft-ui ChoiceList with a checkbox per Agent (search from six): the shared account's 改 (ticked =
 * uses it, unticked = excluded; all ticked by default), the no-sign-in App's 改, and 我的账号's 改 (ticked = given).
 * Save hands the ticked Agents to `onSave`; a refusal stays in the dialog, a save that went through closes it.
 */
export function McpModelAgentChoiceDialog({
  title,
  note = null,
  items,
  initial,
  requireOne = false,
  onSave,
  onClose,
  testId,
}: {
  title: string;
  /** One consequence line under the title ("新建的 Agent 也会用共享账号。"). */
  note?: HelperText | null;
  items: readonly ChoiceListItem[];
  initial: readonly string[];
  /** Save needs at least one ticked Agent. */
  requireOne?: boolean;
  /** Saves the ticked Agents; throws a message to show when refused. */
  onSave: (agentIds: string[]) => Promise<void>;
  onClose: () => void;
  testId: string;
}) {
  const { formatMessage } = useIntl();
  const titleId = useId();
  const [value, setValue] = useState<string[]>(() => [...initial]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const closeLabel = formatMessage({ id: "common.confirm.closeDialog" });

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && !saving) onClose();
  }, [onClose, saving]);
  const handleSave = useCallback(async () => {
    setSaving(true);
    setError("");
    try {
      await onSave(value);
      onClose();
    } catch (saveError) {
      setError(saveError instanceof Error && saveError.message ? saveError.message : formatMessage({ id: "mcpModel.saveFailed" }));
      setSaving(false);
    }
  }, [formatMessage, onClose, onSave, value]);

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        layer={1}
        size="md"
        aria-labelledby={titleId}
        data-testid={testId}
        title={title}
        titleId={titleId}
        closeLabel={closeLabel}
        closeDisabled={saving}
        header={null}
      >
        <DialogActions as={DialogHeader}>
          <DialogTitle id={titleId}>{title}</DialogTitle>
          <DialogClose disabled={saving} aria-label={closeLabel} />
        </DialogActions>
        <DialogBody className="stack-y-3">
          {note ? <Text.Sans size="small" variant="muted" render={<p />} data-testid={`${testId}-note`}>{note}</Text.Sans> : null}
          {error ? <Banner intent="warning" density="sm" data-testid={`${testId}-error`}>{error}</Banner> : null}
          <ChoiceList
            multiple
            aria-labelledby={titleId}
            searchLabel={formatMessage({ id: "mcpModel.agents.search" })}
            searchPlaceholder={formatMessage({ id: "mcpModel.agents.search" })}
            clearSearchLabel={formatMessage({ id: "mcpModel.agents.clearSearch" })}
            noMatchLabel={formatMessage({ id: "mcpModel.agents.noMatch" })}
            empty={formatMessage({ id: "mcpModel.agents.none" })}
            items={items}
            value={value}
            onValueChange={setValue}
            disabled={saving}
          />
        </DialogBody>
        <DialogActions as={DialogFooter}>
          <Button type="button" variant="ghost" size="lg" disabled={saving} onClick={onClose} data-testid={`${testId}-cancel`}>
            {formatMessage({ id: "settings.mcpApp.cancel" })}
          </Button>
          <DialogCommit>
            {(inHead) => (
              <Button
                type="button"
                variant="primary"
                size={inHead ? "md" : "lg"}
                loading={saving}
                disabled={requireOne && value.length === 0}
                onClick={handleSave}
                data-testid={`${testId}-save`}
              >
                {formatMessage({ id: "settings.common.save" })}
              </Button>
            )}
          </DialogCommit>
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}
