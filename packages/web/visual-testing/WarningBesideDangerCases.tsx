import ConfirmDialog from "../src/components/ConfirmDialog";

// raft-ui 0.106.3: light `warning-soft` / `warning-muted` are amber (hue 72), not a pale orange, so a
// warning surface beside a danger one reads as a different colour, not only by its icon. ConfirmDialog
// is the place slock shows both at once: a danger confirmation's message in a destructive Banner and,
// once the action fails, the error in a warning Banner under it. The case's click (sharedCases.json)
// presses Delete, whose action rejects. React only, no parity gate.

export const WARNING_BESIDE_DANGER_CASE_ID = "components.confirm-dialog.danger-with-error";

function noop() {}

function rejectDelete(): Promise<void> {
  return Promise.reject(new Error("Couldn't delete #launch-plan: the server didn't answer. Try again."));
}

export function WarningBesideDangerCase() {
  return (
    <main className="h-dvh bg-layer-canvas font-display text-foreground" data-visual-case={WARNING_BESIDE_DANGER_CASE_ID}>
      <ConfirmDialog
        title="Delete #launch-plan?"
        message="This deletes the channel and its 1,204 messages for everyone. It can't be undone."
        confirmLabel="Delete channel"
        confirmTestId="visual-confirm-delete"
        onConfirm={rejectDelete}
        onClose={noop}
      />
    </main>
  );
}
