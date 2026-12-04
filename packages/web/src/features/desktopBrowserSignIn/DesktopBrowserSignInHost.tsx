import { useCallback, useEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { isRailBrowserOwner, railBrowserOwner } from "@botiverse/raft-shared";
import type { DesktopWebPreviewRaftSignInBridge } from "@botiverse/raft-shared";

import { lazyDialog } from "../../boot/deferredUi";
import { showToast } from "../../components/toastBridge";
import { useAuthStore } from "../../store/authStore";
import { useRailPlacesStore } from "../../store/railPlacesStore";
import { useServerStore } from "../../store/serverStore";
import { afterShownPageLoads, shownBrowserOwner } from "../webPreview/browserViews";
import { getDesktopBridge } from "../../utils/desktopBridge";
import { desktopBrowserSignInRequest, isRegisteredReturnAddress, lookUpSignInAppFirst, registeredReturnAddresses } from "./desktopBrowserSignInRequest";
import { approveWithoutConfirm, firstSignInLookupServer, signInDecidedBy, signInSkipTarget } from "./desktopBrowserSignInSkip";
import type { DesktopBrowserSignInRequest } from "./desktopBrowserSignInRequest";
import type { SignInLookup } from "./desktopBrowserSignInSkip";

// Only a desktop shell with the bridge ever opens it (and it brings the whole setup page): not in the shell bundle.
const DesktopBrowserSignInSheet = lazyDialog(() => import("./DesktopBrowserSignInSheet").then((module) => ({ default: module.DesktopBrowserSignInSheet })));

interface ShownRequest extends DesktopBrowserSignInRequest {
  /** Who was signed in, and which Server showed, when it arrived. */
  accountId: string;
  serverId: string | null;
  /** The App whose page in the main area asked (an App opened from the rail), by its name; null: a page beside a conversation. */
  railApp: string | null;
}

/**
 * The App in the main area whose page shows now (a rail-owned browser, railBrowserOwner), by the name its place has,
 * or `fallback` where its place isn't read; null where the page showing is beside a conversation, or none shows. Only
 * a page that shows can ask to sign in (the shell's rule), so this is the App that asked.
 */
function railAppAsking(fallback: string | null): string | null {
  const owner = shownBrowserOwner();
  if (!isRailBrowserOwner(owner)) return null;
  const places = useRailPlacesStore.getState().snapshot;
  const app = places?.placeableApps.find((each) => railBrowserOwner(places.serverId, each.clientId) === owner);
  return app?.name ?? fallback;
}

function SignInHost({ bridge }: { bridge: DesktopWebPreviewRaftSignInBridge }) {
  const { formatMessage } = useIntl();
  // The toast is worded in the language at the time of the sign-in; read through a ref so the listener stays put.
  const formatRef = useRef(formatMessage);
  useEffect(() => {
    formatRef.current = formatMessage;
  }, [formatMessage]);
  const accountId = useAuthStore((state) => state.user?.id ?? null);
  // Signed out for certain: the session was read and there is none (not "still loading", not "server unreachable").
  const signedOut = useAuthStore((state) => state.initialized && !state.user && !state.accessToken && !state.refreshToken);
  const [shown, setShown] = useState<ShownRequest | null>(null);
  /** The request whose App is being looked up before anything is shown, if any. */
  const checking = useRef<string | null>(null);
  /** A sign-in toast waiting for the page it signed in to load (afterShownPageLoads), cancelled on unmount. */
  const toastWait = useRef<(() => void) | null>(null);

  // Listening before the shell is armed: no request can arrive unheard.
  useEffect(() => {
    // Not shown, and not by the person's choice: the shell ends it and its tab says Raft's sign-in was not available
    // there (`refuse`; a shell that predates it only ends it).
    const refuse = (requestId: string) => (bridge.refuse ? bridge.refuse(requestId) : bridge.cancel(requestId));
    const offRequest = bridge.onRequest((raw) => {
      const request = desktopBrowserSignInRequest(raw);
      const account = useAuthStore.getState().user?.id ?? null;
      if (!request || !account) {
        // Not shown (it would print a page's own text, or nobody is signed in): the shell forgets it.
        if (raw && typeof raw.requestId === "string") refuse(raw.requestId);
        return;
      }
      // One request at a time: the shell has ended the one before (`onClosed`), so only the newest is looked up.
      checking.current = request.requestId;
      const serverId = useServerStore.getState().current?.id ?? null;
      const servers = useServerStore.getState().servers;
      // Before anything shows: the request must name the return address the App is registered with. The Server the
      // decision prefers (the one the request names, else the conversation's) is asked first, and where its answer
      // alone decides as every Server's would, no other is asked: the slowest of many Servers gates nothing then.
      const first = firstSignInLookupServer(request, servers, serverId);
      const decides = (lookup: SignInLookup) => signInDecidedBy(request, lookup, servers, serverId);
      void lookUpSignInAppFirst(request, servers.map((server) => server.id), first, decides).then(async (lookups) => {
        // Ended by the shell, or replaced, while the App was looked up.
        if (checking.current !== request.requestId) return;
        if (!isRegisteredReturnAddress(request.returnUrl, registeredReturnAddresses(lookups)) || useAuthStore.getState().user?.id !== account) {
          checking.current = null;
          // No sheet, no name: the shell forgets it, its tab says so and raises nothing for a while.
          refuse(request.requestId);
          return;
        }
        // Already consented to, for everything it asks, where the sheet would sign in (#proj-workspace:#357): approved
        // without the sheet. The server checks the consent again; any refusal or failure shows the sheet instead.
        const skip = signInSkipTarget(request, lookups, servers, serverId);
        if (skip) {
          const url = await approveWithoutConfirm(request, skip);
          if (checking.current !== request.requestId) return;
          if (url && useAuthStore.getState().user?.id === account) {
            checking.current = null;
            bridge.complete(request.requestId, url);
            // Once the page it signed in has loaded: a toast over the page shows a still of it for the toast's life,
            // and taken now that still is the page on its way, blank (afterShownPageLoads).
            toastWait.current?.();
            toastWait.current = afterShownPageLoads(() => {
              toastWait.current = null;
              showToast({ type: "success", title: formatRef.current({ id: "desktopBrowserSignIn.signedInWithoutAsking" }, { app: skip.name }) });
            });
            return;
          }
        }
        checking.current = null;
        if (useAuthStore.getState().user?.id !== account) {
          refuse(request.requestId);
          return;
        }
        // The App's name as Raft registered it, where its place in the main area isn't read.
        const registered = lookups.find((lookup) => typeof lookup.client.name === "string")?.client.name;
        setShown({ ...request, accountId: account, serverId, railApp: railAppAsking(registered ?? null) });
      });
    });
    const offClosed = bridge.onClosed((requestId) => {
      if (checking.current === requestId) checking.current = null;
      setShown((current) => (current?.requestId === requestId ? null : current));
    });
    return () => {
      offRequest();
      offClosed();
      checking.current = null;
      toastWait.current?.();
      toastWait.current = null;
    };
  }, [bridge]);

  // Whoever is signed in, before arming: an account that follows another with no signed-out state in between must
  // not find the apps of the one before still signed in. The shell empties the browser's storage when its record
  // names another account.
  useEffect(() => {
    if (accountId) bridge.account?.(accountId);
  }, [accountId, bridge]);

  // Armed while someone is signed in, on every Server; disarmed when nobody is, or before the next account is armed.
  useEffect(() => {
    if (!accountId) return;
    bridge.arm(accountId);
    return () => bridge.disarm();
  }, [accountId, bridge]);

  // Every sign-out: the shell empties the browser's storage if this feature ever served it.
  useEffect(() => {
    if (signedOut) bridge.signedOut();
  }, [bridge, signedOut]);

  const requestId = shown?.requestId ?? null;
  const handleResult = useCallback((url: string) => {
    if (requestId) bridge.complete(requestId, url);
    setShown(null);
  }, [bridge, requestId]);
  const handleClose = useCallback(() => {
    if (requestId) bridge.cancel(requestId);
    setShown(null);
  }, [bridge, requestId]);

  // A request raised for another account is never shown to this one (the shell has dropped it too).
  if (!shown || shown.accountId !== accountId) return null;
  return (
    <DesktopBrowserSignInSheet
      key={shown.requestId}
      request={shown}
      preferredServerId={shown.serverId}
      railApp={shown.railApp}
      onResult={handleResult}
      onClose={handleClose}
    />
  );
}

/**
 * Raft Desktop: "Sign in with Raft" pressed on a page of the built-in browser
 * finishes here, without a second Raft sign-in.
 * Mounted once in the app. It tells the shell who is signed in (`account`),
 * arms it for that account (`arm`, before which no request is raised) and
 * tells it when nobody is signed in (`signedOut`), and
 * shows the consent sheet for each request the shell raises, unless the person
 * already consented to that App for everything it asks, where the sheet would
 * sign them in: that one is approved without the sheet, and a toast says so
 * (desktopBrowserSignInSkip.ts). In a browser, or
 * on a shell without `webPreview.raftSignIn`, it is nothing.
 */
export function DesktopBrowserSignInHost() {
  const bridge = getDesktopBridge()?.webPreview?.raftSignIn ?? null;
  return bridge ? <SignInHost bridge={bridge} /> : null;
}
