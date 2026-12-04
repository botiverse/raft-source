import { Copy } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useIntl } from "react-intl";
import {
  Button,
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxHeader,
  ComboboxInput,
  ComboboxInputGroup,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  ComboboxTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemLabel,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  TextSans,
  helperText,
} from "@botiverse/raft-ui";
import AvatarSlot from "../ui/AvatarSlot";
import type { CopyableAgentEnvVars } from "./copyAgentEnvVars";

/** Switch from DropdownMenu to searchable Combobox past 8 candidates (Kirby #proj-runtime:#99). */
const SEARCHABLE_CANDIDATE_THRESHOLD = 8;
const SUMMARY_SPAN_RENDER = <span />;

function candidateSearchLabel(candidate: CopyableAgentEnvVars): string {
  return `${candidate.name} ${candidate.entries.map((entry) => entry.key).join(" ")}`;
}

function CopyCandidateSummary({ candidate }: { candidate: CopyableAgentEnvVars }) {
  const { formatMessage } = useIntl();
  return (
    <TextSans
      render={SUMMARY_SPAN_RENDER}
      size="caption"
      variant="muted"
      className="line-clamp-2 text-footnote"
    >
      {helperText(
        formatMessage(
          { id: "agent.runtimeConfig.copyFromAgentSummary" },
          {
            count: candidate.entries.length,
            names: <span key="names" className="font-mono">{candidate.entries.map((entry) => entry.key).join(", ")}</span>,
          },
        ),
        { why: "consequence", about: "environment variables to copy" },
      )}
    </TextSans>
  );
}

function CopyCandidateMenuItem({
  candidate,
  onPick,
}: {
  candidate: CopyableAgentEnvVars;
  onPick: (candidate: CopyableAgentEnvVars) => void;
}) {
  const handlePick = useCallback(() => onPick(candidate), [candidate, onPick]);
  return (
    <DropdownMenuItem
      onClick={handlePick}
      data-testid={`env-vars-copy-agent-${candidate.agentId}`}
    >
      <AvatarSlot
        context="menu-item"
        type="agent"
        agentAvatarUrl={candidate.avatarUrl}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <DropdownMenuItemLabel>{candidate.name}</DropdownMenuItemLabel>
        <CopyCandidateSummary candidate={candidate} />
      </span>
    </DropdownMenuItem>
  );
}

function SearchableCopyEnvVarsMenu({
  candidates,
  computerName,
  onPick,
}: {
  candidates: readonly CopyableAgentEnvVars[];
  computerName: string;
  onPick: (candidate: CopyableAgentEnvVars) => void;
}) {
  const { formatMessage } = useIntl();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const heading = formatMessage({ id: "agent.runtimeConfig.copyFromAgentHeading" }, { computer: computerName });
  const triggerRender = useMemo(
    () => (
      <Button type="button" size="md" variant="ghost" data-testid="env-vars-copy-from-agent">
        <Copy size={16} aria-hidden="true" />
        {formatMessage({ id: "agent.runtimeConfig.copyFromAgent" })}
      </Button>
    ),
    [formatMessage],
  );
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) setQuery("");
  }, []);
  const handleValueChange = useCallback((picked: CopyableAgentEnvVars | null) => {
    if (!picked) return;
    onPick(picked);
    setQuery("");
    setOpen(false);
  }, [onPick]);
  const renderCandidateItem = useCallback((candidate: CopyableAgentEnvVars) => (
    <ComboboxItem
      key={candidate.agentId}
      value={candidate}
      data-testid={`env-vars-copy-agent-${candidate.agentId}`}
    >
      <AvatarSlot
        context="menu-item"
        type="agent"
        agentAvatarUrl={candidate.avatarUrl}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium text-foreground">{candidate.name}</span>
        <CopyCandidateSummary candidate={candidate} />
      </span>
    </ComboboxItem>
  ), []);

  const isCoarsePointer = typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;

  return (
    <Combobox<CopyableAgentEnvVars>
      autoHighlight
      items={candidates}
      value={null}
      open={open}
      onOpenChange={handleOpenChange}
      onValueChange={handleValueChange}
      inputValue={query}
      onInputValueChange={setQuery}
      itemToStringLabel={candidateSearchLabel}
    >
      <ComboboxTrigger render={triggerRender} />
      <ComboboxContent
        side="bottom"
        align="end"
        sideOffset={4}
        initialFocus={!isCoarsePointer}
        finalFocus
        className="w-72"
        aria-label={formatMessage({ id: "agent.runtimeConfig.copyFromAgentAria" })}
        data-testid="env-vars-copy-menu"
      >
        <ComboboxHeader>
          <ComboboxLabel>{heading}</ComboboxLabel>
        </ComboboxHeader>
        <ComboboxSeparator />
        <ComboboxInputGroup>
          <ComboboxInput
            aria-label={formatMessage({ id: "agent.runtimeConfig.copyFromAgentSearchPlaceholder" })}
            placeholder={formatMessage({ id: "agent.runtimeConfig.copyFromAgentSearchPlaceholder" })}
            suppressPasswordManager
            data-testid="env-vars-copy-search"
          />
        </ComboboxInputGroup>
        <ComboboxList>{renderCandidateItem}</ComboboxList>
        <ComboboxEmpty>{formatMessage({ id: "agent.runtimeConfig.copyFromAgentNoMatch" })}</ComboboxEmpty>
      </ComboboxContent>
    </Combobox>
  );
}

/**
 * #proj-runtime:#99: "Copy from an agent" action beside "+ Add variable" in
 * Advanced → Environment Variables (Kirby's design: ghost md button, 16px Copy
 * icon, raft-ui DropdownMenu aligned to end, 288px wide, Computer heading,
 * AvatarSlot menu-item + two-line summary with Space Mono variable names;
 * switches to searchable Combobox when there are more than 8 candidates).
 * Renders nothing when there are no copyable candidates on this Computer.
 */
export function CopyEnvVarsFromAgentMenu({
  candidates,
  computerName,
  onPick,
}: {
  candidates: readonly CopyableAgentEnvVars[];
  computerName: string;
  onPick: (candidate: CopyableAgentEnvVars) => void;
}) {
  const { formatMessage } = useIntl();
  if (candidates.length === 0) return null;

  if (candidates.length > SEARCHABLE_CANDIDATE_THRESHOLD) {
    return (
      <SearchableCopyEnvVarsMenu
        candidates={candidates}
        computerName={computerName}
        onPick={onPick}
      />
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button type="button" size="md" variant="ghost" data-testid="env-vars-copy-from-agent">
            <Copy size={16} aria-hidden="true" />
            {formatMessage({ id: "agent.runtimeConfig.copyFromAgent" })}
          </Button>
        )}
      />
      <DropdownMenuContent
        side="bottom"
        align="end"
        sideOffset={4}
        className="w-72"
        aria-label={formatMessage({ id: "agent.runtimeConfig.copyFromAgentAria" })}
        data-testid="env-vars-copy-menu"
      >
        <DropdownMenuLabel>
          {formatMessage({ id: "agent.runtimeConfig.copyFromAgentHeading" }, { computer: computerName })}
        </DropdownMenuLabel>
        {candidates.map((candidate) => (
          <CopyCandidateMenuItem key={candidate.agentId} candidate={candidate} onPick={onPick} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
