// The confirm page of an agent:migrate_batch card (#wg-agent-migration:#31,
// contract §2–§4), a dialog opened from the card. It reads the batch on open
// (and on Refresh, and whenever the card is redrawn): every move in order, its
// agent and both Computers by name, and while the batch waits for a person
// each move's live checks (pass, fail or unknown, a failure in the server's
// words). Confirm, enabled only while every check passes, sends the manifest
// hash the page was shown; a refusal marks what it names
// (readAgentMigrationBatchRefusal). Once confirmed, each move's state, and Stop
// (after the move running now, nothing more starts). A server owner or admin
// may withdraw a card nobody confirmed yet (in a phone sheet, at the end of
// the body, since the footer is hidden there). Whether a pending card expired
// is the server's word: its read sends no live checks once expired.

import { useCallback, useEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { RefreshCw } from "lucide-react";
import { Badge, Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, Status, Text, helperText } from "@botiverse/raft-ui";
import type { BadgeProps } from "@botiverse/raft-ui";
import { useServerPermissions } from "../../hooks/useServerPermissions";
import { useTimeFormatter } from "../../hooks/useTimeFormatter";
import type { MessageId } from "../../i18n/messages";
import { useAgentStore } from "../../store/agentStore";
import { useMachineStore } from "../../store/machineStore";
import Banner from "../ui/Banner";
import Tooltip from "../ui/Tooltip";
import { DialogActions, DialogCommit, DialogSheetFooterLink, NarrowDialogContent } from "../ui/NarrowDialog";
import {
  confirmAgentMigrationBatch, readAgentMigrationBatch, readAgentMigrationBatchRefusal, stopAgentMigrationBatch, withdrawAgentMigrationBatch,
} from "./agentMigrationBatchApi";
import type {
  AgentMigrationBatchCheck, AgentMigrationBatchCheckName, AgentMigrationBatchItemPrecheck, AgentMigrationBatchItemState, AgentMigrationBatchState, AgentMigrationBatchView,
} from "./agentMigrationBatchApi";

type Tone = NonNullable<BadgeProps["variant"]>;

// Keyed by what the server sends today; a name or state added later has no
// entry and is shown as sent, in a muted tone (labelOf, toneOf).
const CHECK_LABEL: Partial<Record<string, MessageId>> & Record<AgentMigrationBatchCheckName, MessageId> = {
  permission: "agent.migrationBatch.check.permission",
  source_matches: "agent.migrationBatch.check.sourceMatches",
  no_active_migration: "agent.migrationBatch.check.noActiveMigration",
  target_online: "agent.migrationBatch.check.targetOnline",
  source_online: "agent.migrationBatch.check.sourceOnline",
  runtime: "agent.migrationBatch.check.runtime",
  workspace_size: "agent.migrationBatch.check.workspaceSize",
  target_disk: "agent.migrationBatch.check.targetDisk",
  workers_running: "agent.migrationBatch.check.workersRunning",
};
const CHECK_STATUS: Partial<Record<string, { id: MessageId; tone: "success" | "danger" | "warning" | "muted" }>> & Record<AgentMigrationBatchCheck["status"], { id: MessageId; tone: "success" | "danger" | "warning" | "muted" }> = {
  pass: { id: "agent.migrationBatch.checkStatus.pass", tone: "success" },
  fail: { id: "agent.migrationBatch.checkStatus.fail", tone: "danger" },
  unknown: { id: "agent.migrationBatch.checkStatus.unknown", tone: "muted" },
  // Shown, never blocking (running Workers): yellow.
  warn: { id: "agent.migrationBatch.checkStatus.warn", tone: "warning" },
};
const BATCH_STATE: Partial<Record<string, MessageId>> & Record<AgentMigrationBatchState, MessageId> = {
  pending: "agent.migrationBatch.state.pending",
  running: "agent.migrationBatch.state.running",
  completed: "agent.migrationBatch.state.completed",
  stopped_on_failure: "agent.migrationBatch.state.stoppedOnFailure",
  expired: "agent.migrationBatch.state.expired",
  cancelled: "agent.migrationBatch.state.cancelled",
};
const ITEM_STATE: Partial<Record<string, { id: MessageId; tone: Tone }>> & Record<AgentMigrationBatchItemState, { id: MessageId; tone: Tone }> = {
  pending: { id: "agent.migrationBatch.item.pending", tone: "muted" },
  running: { id: "agent.migrationBatch.item.running", tone: "information" },
  succeeded: { id: "agent.migrationBatch.item.succeeded", tone: "success" },
  failed: { id: "agent.migrationBatch.item.failed", tone: "danger" },
  skipped: { id: "agent.migrationBatch.item.skipped", tone: "muted" },
};

/** A failed move without a code of its own (the single move's generic one). */
const GENERIC_FAILURE_CODE = "MIGRATION_FAILED";

/** A press in flight (a read runs apart from it: `loading`). */
type Busy = "confirm" | "stop" | "withdraw" | null;

export function AgentMigrationBatchDialog({ batchId, revision, onClose, onConfirmStart, onConfirmed, onConfirmFailed }: {
  batchId: string;
  /** Changes when the server redraws the card (a move finished, withdrawn, expired): read the batch again. */
  revision: unknown;
  onClose: () => void;
  /** The funnel's attempt, success and failure (useActionCardDialogFunnel). */
  onConfirmStart: () => void;
  onConfirmed: () => void;
  onConfirmFailed: (err: unknown) => void;
}) {
  const { formatMessage } = useIntl();
  const { formatMessageTime } = useTimeFormatter();
  const { isAdminOrOwner } = useServerPermissions();
  const agents = useAgentStore((state) => state.agents);
  const machines = useMachineStore((state) => state.machines);
  const [view, setView] = useState<AgentMigrationBatchView | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [loading, setLoading] = useState(true);
  // Only the latest read lands: an older answer arriving last never overwrites a newer one.
  const readSeq = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  // What the last press met: the server's sentence (or the page's own line), and the moves it names.
  const [notice, setNotice] = useState<string | null>(null);
  const [denied, setDenied] = useState<readonly number[]>([]);
  const [expired, setExpired] = useState(false);
  const fallback = formatMessage({ id: "agent.migrationBatch.requestFailed" });

  const load = useCallback(async () => {
    const seq = ++readSeq.current;
    setLoading(true);
    try {
      const read = await readAgentMigrationBatch(batchId);
      if (seq !== readSeq.current) return;
      setView(read);
      setLoadError(null);
    } catch (err) {
      if (seq !== readSeq.current) return;
      setLoadError(readAgentMigrationBatchRefusal(err, formatMessage({ id: "agent.migrationBatch.loadFailed" })).message);
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [batchId, formatMessage]);
  useEffect(() => { void load(); }, [load, revision]);
  const refresh = useCallback(() => {
    setNotice(null);
    setDenied([]);
    void load();
  }, [load]);

  const batch = view?.batch ?? null;
  const state = batch?.state ?? null;
  const pending = state === "pending";
  // The server sends no live checks for a pending card past its expiry (its clock, not this browser's).
  const shownExpired = expired || state === "expired" || (pending && view !== null && view.precheck === null);
  const precheck = pending ? view?.precheck ?? null : null;
  const canConfirm = pending && !shownExpired && precheck?.ok === true && denied.length === 0 && busy === null && !loading;
  // Left open past its expiry: read it again then, so the server says it expired.
  const expiresAt = pending && !shownExpired ? batch?.expiresAt ?? null : null;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(() => { void load(); }, Math.max(0, Date.parse(expiresAt) - Date.now()) + 1000);
    return () => window.clearTimeout(timer);
  }, [expiresAt, load]);

  const confirm = useCallback(async () => {
    if (!view) return;
    setBusy("confirm");
    setNotice(null);
    onConfirmStart();
    try {
      await confirmAgentMigrationBatch(batchId, view.batch.manifestSha256);
      onConfirmed();
      setBusy(null);
      await load();
      return;
    } catch (err) {
      onConfirmFailed(err);
      const refusal = readAgentMigrationBatchRefusal(err, fallback);
      setBusy(null);
      if (refusal.kind === "precheck_failed") {
        // The checks confirm ran, in place of the ones shown: the failing moves marked.
        const replaced = refusal.precheck;
        if (replaced) setView((current) => (current ? { ...current, precheck: replaced } : current));
        setNotice(refusal.message);
      } else if (refusal.kind === "manifest_stale") {
        // Mostly an agent that left the Computer the card names: the server's checks say which.
        const replaced = refusal.precheck;
        if (replaced) setView((current) => (current ? { ...current, precheck: replaced } : current));
        else await load();
        setNotice(refusal.message);
      } else if (refusal.kind === "not_pending") {
        await load();
        setNotice(refusal.message);
      } else if (refusal.kind === "expired") {
        setExpired(true);
      } else if (refusal.kind === "permission_denied") {
        setDenied(refusal.items);
        setNotice(refusal.message);
      } else {
        setNotice(refusal.message);
      }
    }
  }, [batchId, fallback, load, onConfirmFailed, onConfirmStart, onConfirmed, view]);

  const run = useCallback(async (kind: "stop" | "withdraw") => {
    setBusy(kind);
    setNotice(null);
    try {
      await (kind === "stop" ? stopAgentMigrationBatch(batchId) : withdrawAgentMigrationBatch(batchId));
      setBusy(null);
      if (kind === "withdraw") onClose();
      else await load();
    } catch (err) {
      setBusy(null);
      const refusal = readAgentMigrationBatchRefusal(err, fallback);
      // Refused because the batch moved on (BATCH_NOT_RUNNING, BATCH_NOT_PENDING, ...): show where it is now.
      await load();
      setNotice(refusal.message);
    }
  }, [batchId, fallback, load, onClose]);
  const confirmClick = useCallback(() => { void confirm(); }, [confirm]);
  const stopClick = useCallback(() => { void run("stop"); }, [run]);
  const withdrawClick = useCallback(() => { void run("withdraw"); }, [run]);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open && busy !== "confirm") onClose();
  }, [busy, onClose]);

  const agentName = (id: string) => {
    const agent = agents.find((candidate) => candidate.id.toLowerCase() === id.toLowerCase());
    return agent ? agent.displayName || agent.name : id.slice(0, 8);
  };
  const computerName = (id: string) => machines.find((machine) => machine.id.toLowerCase() === id.toLowerCase())?.name ?? id.slice(0, 8);
  const title = formatMessage({ id: pending ? "agent.migrationBatch.title.confirm" : "agent.migrationBatch.title.progress" });
  const moves = view?.items ?? [];
  // Stop only keeps LATER moves from starting: with none left waiting, it would do nothing.
  const canStop = state === "running" && moves.some((move) => move.state === "pending");
  const withdrawButton = pending && !shownExpired && isAdminOrOwner
    ? (where: "footer" | "sheet") => (
      <Button
        type="button"
        size={where === "sheet" ? "md" : "lg"}
        variant={where === "sheet" ? "outline" : "ghost"}
        className={where === "sheet" ? "w-full" : undefined}
        disabled={busy !== null}
        loading={busy === "withdraw"}
        onClick={withdrawClick}
        data-testid={where === "sheet" ? "agent-migration-batch-withdraw-sheet" : "agent-migration-batch-withdraw"}
      >
        {formatMessage({ id: busy === "withdraw" ? "agent.migrationBatch.withdrawing" : "agent.migrationBatch.withdraw" })}
      </Button>
    )
    : null;
  const batchStateLabel = (current: string, isExpired: boolean, confirmedAt: string | null) => {
    if (isExpired) return formatMessage({ id: BATCH_STATE.expired });
    // cancelled is both a withdraw (nobody confirmed it) and a Stop.
    if (current === "cancelled" && !confirmedAt) return formatMessage({ id: "agent.migrationBatch.state.withdrawn" });
    const id = BATCH_STATE[current];
    return id ? formatMessage({ id }) : current;
  };

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <NarrowDialogContent
        narrow="sheet"
        size="md"
        aria-busy={busy !== null || loading}
        closeDisabled={busy === "confirm"}
        data-testid="agent-migration-batch-dialog"
        title={title}
        closeLabel={formatMessage({ id: "common.close" })}
        header={(
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogClose aria-label={formatMessage({ id: "common.close" })} disabled={busy === "confirm"} />
          </DialogHeader>
        )}
      >
        <DialogBody className="grid gap-4 font-normal" unstable_scrollArea>
          <div className="flex flex-wrap items-center gap-2">
            {state ? <Badge appearance="soft" variant={pending && !shownExpired ? "default" : "muted"} data-testid="agent-migration-batch-state">{batchStateLabel(state, shownExpired, batch?.confirmedAt ?? null)}</Badge> : null}
            {batch && pending && !shownExpired ? (
              <Text.Mono size="meta" variant="note">{formatMessage({ id: "agent.migrationBatch.expiresAt" }, { time: formatMessageTime(batch.expiresAt) })}</Text.Mono>
            ) : null}
            {precheck ? <Text.Mono size="meta" variant="note">{formatMessage({ id: "agent.migrationBatch.checkedAt" }, { time: formatMessageTime(precheck.checkedAt) })}</Text.Mono> : null}
            {/* An icon button at its own size, not squashed to the badge's 22px: a control is never sized to
                content beside it (Jasper, #proj-mobile:38e3d243 B2). icon-sm is 28px with a 44px hit area. */}
            <Tooltip content={formatMessage({ id: "agent.migrationBatch.refresh" })}>
              <Button
                type="button"
                size="icon-sm"
                variant="outline"
                aria-label={formatMessage({ id: "agent.migrationBatch.refresh" })}
                loading={loading}
                loadingLabel={formatMessage({ id: "common.refreshing" })}
                disabled={busy !== null}
                onClick={refresh}
                data-testid="agent-migration-batch-refresh"
              >
                <RefreshCw aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
          {pending ? <Text.Sans size="small">{formatMessage({ id: "agent.migrationBatch.order" })}</Text.Sans> : null}
          {loadError ? <Banner intent="warning" density="sm">{recovery(loadError)}</Banner> : null}
          {shownExpired ? <Banner intent="warning" density="sm" data-testid="agent-migration-batch-expired">{recovery(formatMessage({ id: "agent.migrationBatch.expired" }))}</Banner> : null}
          {pending && !shownExpired && precheck && !precheck.ok && !notice ? <Banner intent="warning" density="sm">{recovery(formatMessage({ id: "agent.migrationBatch.blocked" }))}</Banner> : null}
          {notice ? <Banner intent="warning" density="sm" data-testid="agent-migration-batch-notice">{recovery(notice)}</Banner> : null}
          {/* Hand-rolled: ListRow is one line and a value; Steps is a progress stepper (wait/process/finish/error), but
              before confirming a move is ready, blocked, not allowed or unchecked, none of them a step done, and
              after it a move can also be skipped. One list serves both. */}
          <ol className="grid gap-3" data-testid="agent-migration-batch-moves">
            {moves.map((move) => {
              const checked = precheck?.items.find((item) => item.index === move.index) ?? null;
              const mark = pending ? moveMark(checked, denied.includes(move.index)) : ITEM_STATE[move.state] ?? null;
              const tone: Tone = mark?.tone ?? "muted";
              return (
                <li key={move.index} className="grid gap-1" data-batch-move={move.index} data-batch-move-mark={tone}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Text.Mono size="meta" variant="note">{formatMessage({ id: "agent.migrationBatch.moveLabel" }, { n: move.index + 1 })}</Text.Mono>
                    <Text.Sans size="small" className="font-semibold">{agentName(move.agentId)}</Text.Sans>
                    <Badge appearance="soft" variant={tone}>{mark ? formatMessage({ id: mark.id }) : move.state}</Badge>
                  </div>
                  <Text.Sans size="small" variant="note">
                    {formatMessage({ id: "agent.migrationBatch.route" }, { from: computerName(move.sourceMachineId), to: computerName(move.targetMachineId) })}
                  </Text.Sans>
                  {!pending && move.state === "failed" ? (
                    <Text.Sans size="small" variant="danger">
                      {move.failureMessage
                        ? formatMessage({ id: "agent.migrationBatch.failure" }, { code: move.failureCode ?? GENERIC_FAILURE_CODE, message: move.failureMessage })
                        : move.failureCode ?? GENERIC_FAILURE_CODE}
                    </Text.Sans>
                  ) : null}
                  {checked ? (
                    <ul className="grid gap-0.5 ps-1" data-batch-move-checks="">
                      {checked.checks.map((check) => {
                        const label = CHECK_LABEL[check.check];
                        const status = CHECK_STATUS[check.status];
                        return (
                        <li key={check.check} className="flex items-baseline gap-2" data-batch-check={check.check} data-batch-check-status={check.status}>
                          <Status variant={status?.tone ?? "muted"} aria-hidden className="shrink-0" />
                          <Text.Sans size="small" variant={check.status === "fail" ? "danger" : check.status === "warn" ? "warning" : "default"}>
                            {formatMessage({ id: "agent.migrationBatch.checkLine" }, {
                              check: label ? formatMessage({ id: label }) : check.check,
                              status: status ? formatMessage({ id: status.id }) : check.status,
                            })}
                            {check.status !== "pass" && check.message ? <span className="block">{check.message}</span> : null}
                          </Text.Sans>
                        </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ol>
          {canStop ? <Text.Sans size="small" variant="note">{formatMessage({ id: "agent.migrationBatch.stopNote" })}</Text.Sans> : null}
          {/* The footer is hidden in a phone sheet; Withdraw is the body's last item there. */}
          {withdrawButton ? <DialogSheetFooterLink>{withdrawButton("sheet")}</DialogSheetFooterLink> : null}
        </DialogBody>
        <DialogActions as={DialogFooter}>
          {withdrawButton ? withdrawButton("footer") : null}
          <DialogClose render={<Button size="lg" variant="ghost" />} disabled={busy === "confirm"}>
            {formatMessage({ id: "common.close" })}
          </DialogClose>
          {pending ? (
            <DialogCommit>
              {(inHead) => (
                // Orange (DS button.md "Which color"), as a single move's: moving pauses the agents.
                <Button type="button" size={inHead ? "md" : "lg"} variant="warning" disabled={!canConfirm} loading={busy === "confirm"} onClick={confirmClick} data-testid="agent-migration-batch-confirm">
                  {busy === "confirm"
                    ? formatMessage({ id: "agent.migrationBatch.confirming" })
                    : formatMessage({ id: "agent.migrationBatch.confirm" }, { count: moves.length })}
                </Button>
              )}
            </DialogCommit>
          ) : canStop ? (
            <DialogCommit>
              {(inHead) => (
                <Button type="button" size={inHead ? "md" : "lg"} variant="warning" disabled={busy !== null} loading={busy === "stop"} onClick={stopClick} data-testid="agent-migration-batch-stop">
                  {formatMessage({ id: busy === "stop" ? "agent.migrationBatch.stopping" : "agent.migrationBatch.stop" })}
                </Button>
              )}
            </DialogCommit>
          ) : null}
        </DialogActions>
      </NarrowDialogContent>
    </Dialog>
  );
}

/** A refusal or a block, and what to do about it (DS helper text: recovery). */
const recovery = (text: string) => helperText(text, { why: "recovery", about: "batch migration" });

/** A waiting move's mark: not this person's to move, a failing check, every check passed, or not checked. */
function moveMark(checked: AgentMigrationBatchItemPrecheck | null, denied: boolean): { id: MessageId; tone: Tone } {
  if (denied) return { id: "agent.migrationBatch.mark.notAllowed", tone: "danger" };
  if (!checked) return { id: "agent.migrationBatch.mark.unchecked", tone: "muted" };
  return checked.ok ? { id: "agent.migrationBatch.mark.ready", tone: "success" } : { id: "agent.migrationBatch.mark.blocked", tone: "danger" };
}
