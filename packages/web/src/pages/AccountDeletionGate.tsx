/**
 * The app, or what stands in for it while an account deletion is in play
 * (store/accountDeletionPending.ts): the confirmation right after this tab
 * requested it, or the pending page once any request was refused with 403
 * `account_deletion_pending`. App mounts it around the whole shell, so
 * nothing in the shell keeps asking.
 */
import { Suspense } from "react";
import type { ReactNode } from "react";

import { lazyPanel } from "../boot/deferredUi";
import { useAccountDeletionPendingStore } from "../store/accountDeletionPending";

const AccountDeletionPendingPage = lazyPanel(() => import("./AccountDeletionPendingPage").then((mod) => ({ default: mod.AccountDeletionPendingPage })));
const AccountDeletionRequestedPage = lazyPanel(() => import("./AccountDeletionRequestedPage").then((mod) => ({ default: mod.AccountDeletionRequestedPage })));

export function AccountDeletionGate({ children }: { children: ReactNode }) {
  const requested = useAccountDeletionPendingStore((state) => state.requested);
  const pending = useAccountDeletionPendingStore((state) => state.pending);
  if (requested) {
    return (
      <Suspense fallback={null}>
        <AccountDeletionRequestedPage scheduledFor={requested.scheduledFor} />
      </Suspense>
    );
  }
  return pending ? (
    <Suspense fallback={null}>
      <AccountDeletionPendingPage />
    </Suspense>
  ) : <>{children}</>;
}
