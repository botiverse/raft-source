// Zero-dependency tracker for synchronous in-flight `applyLocalMessagePatch`
// calls so leaf helpers (such as `threadMessages.ts`) can report a match
// without creating a module-evaluation cycle through `messageUpdatedApply.ts` ->
// `inboxStore.ts` -> `threadStore.ts`.

export interface ActiveLocalPatchContext {
  targetMessageId: string;
  matched: boolean;
}

const activeLocalPatchStack: ActiveLocalPatchContext[] = [];

export function pushActiveLocalPatchContext(ctx: ActiveLocalPatchContext): void {
  activeLocalPatchStack.push(ctx);
}

export function popActiveLocalPatchContext(): void {
  activeLocalPatchStack.pop();
}

/**
 * Called by thread parent / thread reply patch helpers when an in-flight
 * `applyLocalMessagePatch` matched a held message by ID, even if the outer
 * `subscribeMessageUpdated` callback returns `void`.
 */
export function noteLocalMessagePatchMatched(messageId: string): void {
  for (let i = activeLocalPatchStack.length - 1; i >= 0; i -= 1) {
    const ctx = activeLocalPatchStack[i]!;
    if (ctx.targetMessageId === messageId) {
      ctx.matched = true;
    }
  }
}
