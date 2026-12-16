import { useCallback, useState } from "react";
import { useIntl } from "react-intl";
import { Button, Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger, Text, TextLink, helperText, useToast } from "@botiverse/raft-ui";
import { PopoverBody } from "@botiverse/raft-ui/wip";
import { TriangleAlert, X } from "lucide-react";
import type { ArtifactAgentFollower } from "@botiverse/raft-shared";

import { FaceStack } from "../../components/layout/FaceStack";
import AvatarSlot from "../../components/ui/AvatarSlot";
import Tooltip from "../../components/ui/Tooltip";
import { artifactShareHost } from "./artifactShareHost";
import { POLITE_ERROR } from "./artifactToasts";
import type { ArtifactAgentFollowersState } from "./useArtifactAgentFollowers";
import { useCloseOnExternalLeave } from "./useCloseOnExternalLeave";

function stopEventPropagation(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

function ArtifactAgentFollowerRow({
  agent,
  removing,
  onRemove,
  onClosePopover,
}: {
  agent: ArtifactAgentFollower;
  removing: boolean;
  onRemove: (agentId: string, agentLabel: string) => void;
  onClosePopover: () => void;
}) {
  const { formatMessage } = useIntl();
  const host = artifactShareHost();
  const openPerson = host.useOpenPerson();
  const HostRow = host.AgentFollowerRow;
  const agentLabel = agent.displayName || agent.name;
  const serverLabel = agent.serverName || agent.serverSlug;
  const removeLabel = formatMessage({ id: "thread.followers.remove" }, { agent: agentLabel });

  const openAgentProfile = useCallback(() => {
    if (!openPerson) return;
    onClosePopover();
    openPerson({ type: "agent", id: agent.id });
  }, [agent.id, onClosePopover, openPerson]);

  const handleRemoveClick = useCallback(() => {
    if (!agent.canRemove) return;
    onRemove(agent.id, agentLabel);
  }, [agent.canRemove, agent.id, agentLabel, onRemove]);

  if (HostRow) {
    return (
      <HostRow
        agent={agent}
        removing={removing}
        onRemove={onRemove}
        onOpenProfile={openPerson ? openAgentProfile : undefined}
      />
    );
  }

  const identity = (
    <>
      <AvatarSlot context="sidebar-list" type="agent" agentAvatarUrl={agent.avatarUrl} />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-callout">
        <span className="min-w-0 shrink truncate group-hover/follower:underline">{agentLabel}</span>
        {agent.isCurrentServer === false && serverLabel ? (
          <Text.Sans render={<span />} size="caption" variant="note" data-testid="artifact-follower-origin-server" className="min-w-0 shrink-[999] truncate font-normal">
            {serverLabel}
          </Text.Sans>
        ) : null}
      </span>
    </>
  );

  return (
    <div data-testid="artifact-follower-row" className="flex min-w-0 items-center gap-2 rounded-chip px-2 py-1.5">
      {openPerson ? (
        <TextLink
          variant="strong"
          onClick={openAgentProfile}
          className="group/follower flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-start font-normal hover:no-underline"
          data-testid="artifact-follower-open"
        >
          {identity}
        </TextLink>
      ) : identity}
      {agent.canRemove ? (
        <Tooltip content={removeLabel}>
          <Button
            type="button"
            size="icon-md"
            variant="ghost"
            disabled={removing}
            onClick={handleRemoveClick}
            aria-label={removeLabel}
            data-testid="artifact-follower-remove"
          >
            <X size={14} />
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );
}

/**
 * Artifact viewer head & folded-menu control for following agents (#proj-workspace:#515).
 * Mirrors `ThreadAgentFollowers` in visual treatment (FaceStack + mono count, `w-72` popover,
 * `ChannelMemberRow` rows, instant removal with Undo toast); rows the person cannot remove
 * omit the `×` action entirely.
 */
export function ArtifactAgentFollowersControl({
  roster,
  folded,
  initialOpen = false,
}: {
  roster: ArtifactAgentFollowersState;
  /** When folded into ⋯ (narrow desktop column or phone), no header button renders; ⋯ opens this popover under `anchor`. */
  folded?: { open: boolean; onOpenChange: (open: boolean) => void; anchor: HTMLElement | null };
  /** Open on mount (visual-testing fixtures only). */
  initialOpen?: boolean;
}) {
  const { formatMessage } = useIntl();
  const toast = useToast();
  const [open, setOpen] = useState(initialOpen);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const closePopover = useCallback(() => {
    if (folded) folded.onOpenChange(false);
    else setOpen(false);
  }, [folded]);

  const isOpen = folded ? folded.open : open;
  // No backdrop: a press inside the Artifact's iframe closes the followers popover too.
  useCloseOnExternalLeave(isOpen, closePopover);

  const handleRemove = useCallback(async (agentId: string, agentLabel: string) => {
    const removingLast = roster.agents.length <= 1;
    setRemovingId(agentId);
    try {
      const undoToken = await roster.remove(agentId);
      if (!undoToken) return;
      if (removingLast) closePopover();
      const removedToastId = toast.success(
        formatMessage({ id: "artifacts.followers.removed" }, { agent: agentLabel }),
        {
          dismissible: false,
          contentClassName: "thread-follower-removal-toast",
          action: {
            label: formatMessage({ id: "thread.followers.undo" }),
            onClick: () => {
              toast.dismiss(removedToastId);
              void roster.restore(agentId, undoToken).then(
                (restored) => {
                  if (restored) toast.success(formatMessage({ id: "thread.followers.restored" }, { agent: agentLabel }));
                },
                () => {
                  toast.error(formatMessage({ id: "thread.followers.removeFailed" }), POLITE_ERROR);
                },
              );
            },
          },
        },
      );
    } catch {
      toast.error(formatMessage({ id: "thread.followers.removeFailed" }), POLITE_ERROR);
    } finally {
      setRemovingId(null);
    }
  }, [closePopover, formatMessage, roster, toast]);

  if (!roster.loaded && !roster.error) return null;
  if (roster.loaded && !roster.error && roster.agents.length === 0) return null;

  const { agents } = roster;
  const label = roster.error
    ? formatMessage({ id: "thread.followers.loadFailed" })
    : formatMessage({ id: "thread.followers.label" }, { count: agents.length });

  return (
    <Popover open={isOpen} onOpenChange={folded ? folded.onOpenChange : setOpen}>
      {folded ? null : (
        <Tooltip content={label}>
          <PopoverTrigger
            render={(
              <Button
                type="button"
                onClick={stopEventPropagation}
                onPointerDown={stopEventPropagation}
                size="md"
                variant="ghost"
                className="gap-1.5 px-1.5 md:pointer-fine:h-(--bar-button-size) md:pointer-fine:rounded-(--bar-button-radius)"
                aria-label={label}
                data-testid="artifact-followers-header-trigger"
              >
                {roster.error ? (
                  <TriangleAlert size={14} aria-hidden="true" />
                ) : (
                  <FaceStack still testId="artifact-followers-header-faces">
                    {agents.slice(0, 3).map((agent) => (
                      <AvatarSlot key={agent.id} context="sidebar-list" type="agent" agentAvatarUrl={agent.avatarUrl} />
                    ))}
                  </FaceStack>
                )}
                {roster.error ? null : <span className="font-mono text-mono-meta">{agents.length}</span>}
              </Button>
            )}
          />
        </Tooltip>
      )}
      <PopoverContent
        anchor={folded?.anchor ?? undefined}
        side="bottom"
        align="end"
        sideOffset={6}
        className="w-72"
        data-testid="artifact-followers-popover"
      >
        <PopoverHeader>
          <PopoverTitle>{formatMessage({ id: "thread.followers.title" })}</PopoverTitle>
        </PopoverHeader>
        <PopoverBody className="p-2" role="region" aria-label={formatMessage({ id: "thread.followers.title" })}>
          {roster.loading && !roster.loaded ? (
            <div className="px-2 py-4 text-center" data-testid="artifact-followers-loading">
              <Text.Sans size="small" variant="note">
                {formatMessage({ id: "thread.followers.loading" })}
              </Text.Sans>
            </div>
          ) : roster.error ? (
            <div className="flex flex-col items-center gap-2 px-2 py-4 text-center" data-testid="artifact-followers-error">
              <TriangleAlert size={18} aria-hidden="true" />
              <Text.Sans size="small" variant="muted">
                {helperText(formatMessage({ id: "thread.followers.loadFailed" }), { why: "recovery", about: "followers" })}
              </Text.Sans>
              <Button variant="outline" size="md" type="button" onClick={roster.reload}>
                {formatMessage({ id: "thread.followers.retry" })}
              </Button>
            </div>
          ) : agents.length === 0 ? (
            <div className="px-2 py-4 text-center" data-testid="artifact-followers-empty">
              <Text.Sans size="small" variant="note">
                {formatMessage({ id: "artifacts.followers.empty" })}
              </Text.Sans>
            </div>
          ) : agents.map((agent) => (
            <ArtifactAgentFollowerRow
              key={agent.id}
              agent={agent}
              removing={removingId === agent.id}
              onRemove={handleRemove}
              onClosePopover={closePopover}
            />
          ))}
        </PopoverBody>
      </PopoverContent>
    </Popover>
  );
}
