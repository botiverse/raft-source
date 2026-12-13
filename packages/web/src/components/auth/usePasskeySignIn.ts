/**
 * Passkey sign-in on the sign-in page (#triage:#135; the link's rule is
 * tygg's, 2026-11-10, #triage:5c43fdb1, replacing design v2 D3's "only on a
 * device that used a passkey before"):
 *
 *   - Everyone gets the browser's own passkey autofill on the email field
 *     (`autocomplete="username webauthn"` + a pending `mediation:
 *     "conditional"` request), which shows nothing to someone without a
 *     passkey (design login-none / login-autofill). Feature-detected; a
 *     browser without it, or a server without passkeys, gets nothing.
 *   - "Sign In with a Passkey" shows to everyone whose browser can use
 *     passkeys (design login-passkey-link), until the server says it has
 *     none. Its prompt is discoverable (empty allowCredentials) and not
 *     conditional, so the browser also offers a passkey on another device:
 *     a phone's passkey signs in on a computer that has none. Raft Desktop
 *     can't use passkeys here (webauthn.ts) and shows its own handoff link
 *     instead (desktopPasskeySignIn.ts).
 *
 * Server (routes/auth.ts): POST /auth/passkey/options {} -> { options,
 * expiresAt } (discoverable, single-use challenge, so each attempt fetches
 * fresh options); POST /auth/passkey/verify { challenge, response } -> the
 * password sign-in's body. Every refusal is 401 `passkey_not_recognized`;
 * `passkeys_unavailable` hides the link. Only the code is read, never the
 * status: the server answered it with 503 up to v1.21.44 and 404 after. A passkey is both factors: no
 * second step follows.
 *
 * Closing the browser's prompt is not an error: the autofill says nothing,
 * and after the link the page only says the prompt was closed (design
 * login-passkey-cancel).
 *
 * Passkeys under the old RP ID (raft.build → app.raft.build,
 * #proj-landing:3bfc5b9c): options take `rp: "current" | "legacy"`; the
 * autofill and the link ask for the default (current) group, and only while
 * the server also verifies the old one does its answer carry `rp`. Then, when
 * the link's prompt ends in NotAllowedError (nothing to pick for the current
 * RP ID, or closed), "Use an earlier passkey" shows under it: a click asks
 * for `rp: "legacy"` and prompts again. Never a second prompt on its own; 404
 * `passkey_rp_unavailable` takes the line away. An earlier passkey keeps
 * working as it is: nothing asks to replace it (artin, #proj-mobile:#188).
 *
 * Which group comes first (#proj-auth:#2): once a passkey in a group signs
 * in here (the link, its second line, the autofill, a second step or a
 * step-up) while the server names groups, this device remembers that group
 * (passkeyRpGroups.ts; no account). The link and the autofill then ask it
 * first, and the second line offers the other one: "Use an earlier passkey"
 * after the current group, "Use a newer passkey" after the legacy one. A 404
 * for the remembered group (its RP ID gone) forgets it and asks the current
 * group instead, in the same click. After the link's prompt found nothing,
 * the notice also points to "Use an earlier passkey" while it shows.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIntl } from "react-intl";

import api from "../../api/client";
import { useAuthStore } from "../../store/authStore";
import { getApiErrorResponse, refusalSentenceOf } from "../../utils/apiErrorResponse";
import { emitWebEvent } from "../../utils/webAuthTrace";
import {
  canAutofillPasskeys,
  canUsePasskeys,
  getPasskeyAssertion,
  isPasskeyCancel,
} from "./webauthn";
import { forgetPasskeyRpGroup, otherRp, rememberedPasskeyRpGroup, rememberPasskeyRpGroup } from "./passkeyRpGroups";
import type { PasskeyRpGroup } from "./passkeyRpGroups";
import type { PasskeyRequestOptionsJSON } from "./webauthn";

/** The email field's autocomplete with the passkey autofill (invisible without a passkey). */
export const EMAIL_AUTOCOMPLETE_WITH_PASSKEYS = "username webauthn";

/** `legacyRp`: the server also verifies passkeys under the old RP ID (its answer names the group). */
async function startPasskeySignIn(rp: PasskeyRpGroup = "current"): Promise<{ options: PasskeyRequestOptionsJSON; legacyRp: boolean }> {
  const { data } = await api.post<{ options: PasskeyRequestOptionsJSON; expiresAt: string; rp?: PasskeyRpGroup }>(
    "/auth/passkey/options",
    rp === "legacy" ? { rp } : {},
  );
  return { options: data.options, legacyRp: typeof data.rp === "string" };
}

/** A 404 to a start for one RP group other than `passkeys_unavailable`: that RP ID is gone. */
function isRpGone(err: unknown): boolean {
  const failure = getApiErrorResponse(err);
  // refusal-ok: a 404 to a start for one RP is that RP gone (passkey_rp_unavailable only names it).
  return failure?.status === 404 && failure.code !== "passkeys_unavailable";
}

/**
 * Options for the group this device remembers, else the current one; a
 * remembered group whose RP ID is gone is forgotten and the current group
 * asked instead. `rp`: the group the options are for.
 */
async function startRememberedPasskeySignIn(): Promise<{ options: PasskeyRequestOptionsJSON; legacyRp: boolean; rp: PasskeyRpGroup }> {
  const remembered = rememberedPasskeyRpGroup();
  if (remembered === "legacy") {
    try {
      return { ...(await startPasskeySignIn("legacy")), rp: "legacy" };
    } catch (err) {
      if (!isRpGone(err)) throw err;
      forgetPasskeyRpGroup();
    }
  }
  return { ...(await startPasskeySignIn("current")), rp: "current" };
}

export type PasskeySignInNotice = { intent: "info" | "warning"; message: string };

/**
 * `enabled`: false for an account-link sign-in (the passkey sign-in can't
 * complete a pending link) and anywhere else passkeys must stay out.
 */
export function usePasskeySignIn(enabled: boolean) {
  const { formatMessage } = useIntl();
  const loginWithPasskey = useAuthStore((s) => s.loginWithPasskey);
  // Read once per page: whether this browser can use passkeys at all.
  const supported = useMemo(() => enabled && canUsePasskeys(), [enabled]);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<PasskeySignInNotice | null>(null);
  // The link's second line, after its prompt found nothing to pick: the other group (see the file comment).
  const [secondOffered, setSecondOffered] = useState<PasskeyRpGroup | null>(null);
  // Bumped after a failed attempt: the autofill starts again with fresh options.
  const [round, setRound] = useState(0);
  const autofill = useRef<AbortController | null>(null);
  // The link's attempt, from the click until its prompt is answered (state lags a double click).
  const linkPending = useRef(false);

  /** Signs in with an answered assertion; false when it was refused (with a notice, except an autofill browser error). */
  const finish = useCallback(async (
    options: PasskeyRequestOptionsJSON,
    attempt: () => ReturnType<typeof getPasskeyAssertion>,
    signal?: AbortSignal,
  ) => {
    let response: Awaited<ReturnType<typeof getPasskeyAssertion>>;
    try {
      response = await attempt();
    } catch (err) {
      if (signal?.aborted) return false;
      setBusy(false);
      if (isPasskeyCancel(err)) return false;
      // The autofill runs on its own as the page opens, so its browser call
      // failing (usually before anything is picked: no authenticator, an
      // option it doesn't support) is not a sign-in the person tried. It is
      // traced, not shown, and the autofill isn't restarted (a persistent
      // error used to loop: fresh options, same error, again; #triage:989056fc).
      // After the link's click it is a failure as before.
      if (signal) {
        emitWebEvent("slock.auth.passkey_autofill_failed", { error_name: err instanceof Error ? err.name : "unknown" });
        return false;
      }
      setNotice({ intent: "warning", message: formatMessage({ id: "pages.login.failed" }) });
      setRound((current) => current + 1);
      return false;
    }
    try {
      setBusy(true);
      setNotice(null);
      await loginWithPasskey(options.challenge, response);
      return true;
    } catch (err) {
      // An autofill the link replaced: the link's attempt owns the page now.
      if (signal?.aborted) return false;
      setBusy(false);
      if (isPasskeyCancel(err)) return false;
      const failure = getApiErrorResponse(err);
      if (failure?.code === "passkeys_unavailable") {
        setUnavailable(true);
        return false;
      }
      // The server's sentence (passkey_not_recognized only picked wording).
      setNotice({ intent: "warning", message: refusalSentenceOf(err) ?? formatMessage({ id: "pages.login.failed" }) });
      setRound((current) => current + 1);
      return false;
    }
  }, [formatMessage, loginWithPasskey]);

  const runAutofill = useCallback(async (signal: AbortSignal) => {
    if (!(await canAutofillPasskeys()) || signal.aborted) return;
    let started: Awaited<ReturnType<typeof startRememberedPasskeySignIn>>;
    try {
      started = await startRememberedPasskeySignIn();
    } catch (err) {
      // Nothing to show for the autofill; without passkeys on the server the link goes too.
      if (getApiErrorResponse(err)?.code === "passkeys_unavailable") setUnavailable(true);
      return;
    }
    if (signal.aborted) return;
    const { options, legacyRp, rp } = started;
    const signedIn = await finish(options, () => getPasskeyAssertion(options, { conditional: true, signal }), signal);
    if (signedIn && legacyRp) rememberPasskeyRpGroup(rp);
  }, [finish]);

  useEffect(() => {
    if (!enabled || unavailable) return undefined;
    const controller = new AbortController();
    autofill.current = controller;
    void runAutofill(controller.signal);
    return () => {
      controller.abort();
      if (autofill.current === controller) autofill.current = null;
    };
  }, [enabled, round, runAutofill, unavailable]);

  /** `second`: the group the second line offers; absent for the link itself (the remembered group first). */
  const runLink = useCallback(async (second?: PasskeyRpGroup) => {
    // One WebAuthn request at a time: the link's prompt replaces the autofill.
    autofill.current?.abort();
    setNotice(null);
    setBusy(true);
    let started: Awaited<ReturnType<typeof startRememberedPasskeySignIn>>;
    try {
      started = second ? { ...(await startPasskeySignIn(second)), rp: second } : await startRememberedPasskeySignIn();
    } catch (err) {
      setBusy(false);
      const failure = getApiErrorResponse(err);
      if (failure?.code === "passkeys_unavailable") setUnavailable(true);
      else setNotice({ intent: "warning", message: refusalSentenceOf(err) ?? formatMessage({ id: "pages.login.failed" }) });
      // The server no longer verifies passkeys under that RP ID.
      if (second && isRpGone(err)) {
        setSecondOffered(null);
        if (rememberedPasskeyRpGroup() === second) forgetPasskeyRpGroup();
      }
      setRound((current) => current + 1);
      return;
    }
    const { options, legacyRp, rp } = started;
    let cancelled = false;
    let nothingPicked = false;
    const signedIn = await finish(options, async () => {
      try {
        // A prompt (not the autofill): it also offers a passkey on another device.
        return await getPasskeyAssertion(options);
      } catch (err) {
        cancelled = isPasskeyCancel(err);
        nothingPicked = err instanceof Error && err.name === "NotAllowedError";
        throw err;
      }
    });
    if (signedIn && legacyRp) rememberPasskeyRpGroup(rp);
    // The link's own prompt found nothing: its second line offers the other group.
    const offered = !second && nothingPicked && legacyRp ? otherRp(rp) : null;
    if (offered) setSecondOffered(offered);
    if (cancelled) {
      // Point to "Use an earlier passkey" while the link's prompt shows it.
      const id = offered === "legacy" ? "auth.passkey.cancelledTryEarlier" : "auth.passkey.cancelled";
      setNotice({ intent: "info", message: formatMessage({ id }) });
      setRound((current) => current + 1);
    }
    if (!signedIn) setBusy(false);
  }, [finish, formatMessage]);

  const signInWithLink = useCallback(async (second?: PasskeyRpGroup) => {
    if (busy || linkPending.current) return;
    linkPending.current = true;
    try {
      await runLink(second);
    } finally {
      linkPending.current = false;
    }
  }, [busy, runLink]);

  const handleLinkClick = useCallback(() => {
    void signInWithLink();
  }, [signInWithLink]);

  const handleSecondClick = useCallback(() => {
    if (secondOffered) void signInWithLink(secondOffered);
  }, [secondOffered, signInWithLink]);

  return {
    /** Show "Sign In with a Passkey" (design login-passkey-link). */
    linkShown: supported && !unavailable,
    busy,
    notice,
    signInWithLink: handleLinkClick,
    /**
     * The group the line under the link offers, null for no line: "Use an
     * earlier passkey" (legacy) or "Use a newer passkey" (current); see the file comment.
     */
    secondLine: supported && !unavailable ? secondOffered : null,
    signInWithSecondLine: handleSecondClick,
  };
}
