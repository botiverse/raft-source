// A connect card (integration:connect_mcp) that asks ONE person for their own
// account (#wg-apps-ux:#49 item 4, design acct-10; server:
// services/managedMcpAccountRequests.ts, docs/development/managed-mcp-connectors.md):
// the card's action has `addressee` and `expiresAt`, its title is the
// server's "{agent} wants to use your {app} account". The frame's part of it:
//
//   - The person asked reads one line ("{agent} acts with your account…")
//     and two buttons, Not now (frameless) and Use my account (bordered). The
//     server decides at the press (POST /mcp/account-requests/:id/use):
//     `granted` (one tap), `confirm` (Raft's dialog: whose Agent it is, the
//     account, how many tools; a sheet on a phone) or `sign_in` (the normal
//     personal sign-in, useMcpOAuthSignIn, whose callback records the grant).
//     Their own answer is read back on mount (GET …/:id): "You gave {agent}
//     your {account} account", or "Skipped · Don’t ask again", whose link
//     asks the server to stop asking (decline `{ stopAsking: true }`).
//     Not now waits 1.5 s for an Undo before it is sent (DS Cards in messages,
//     "Undo after an answer"); Use my account is sent at once (Kirby,
//     #wg-apps-ux:#52): the server decides at the press whether a confirm step
//     or a sign-in follows, which is the chance to stop, and a grant is taken
//     back in Settings › App authorizations.
//   - Everyone else reads "{agent} wants to use {person}'s {app} account" (the
//     server's title says "your", which is the addressee's alone), then
//     Waiting while it is open, "Waiting on {person} to answer" in its action
//     row (the frame's addressed card, useActionCardAccess and
//     ActionCardWaitingOnRow), and "Answered" once it is,
//     the same whatever the answer: the server never tells the channel which.
//   - Past its `expiresAt` (24 h) it reads Expired, "This request has expired".
//
// The server's muted "Asked of {person}" line is not drawn on the web: the
// action row already names whom it waits on. Without `addressee` it is today's
// open connect card (McpConnectCardSlot), untouched.
//
// Errors branch on the HTTP status, never on a code (refusalCodes.ts lists
// the codes a client may act on): 410 expired, 404 not this viewer's (no
// buttons), 409 answered or unavailable (re-read, and the server's sentence;
// an App turned off reads in local words).
//
// A press may also answer `not_given` with a reason (#wg-apps-ux:#61): the
// Agent can't be given this person's account by the settings page's rule.
// Nothing was written and the card stays open, so it is not an error: one
// neutral note in the action row says why, until the next press.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIntl } from "react-intl";
import { Button, MessageActionCardActions, MessageActionCardActionsNote, RadioGroup, RadioGroupItem, TextLink, helperText, toast } from "@botiverse/raft-ui";
import type { ActionCardMetadata, ActionCardRenderedCard } from "@botiverse/raft-shared";
import api from "../../api/client";
import { useAgentStore } from "../../store/agentStore";
import { refusalCodeOf } from "../../utils/apiErrorResponse";
import ConfirmDialog from "../ConfirmDialog";
import { CardText } from "../message/CardElements";
import { mcpAppErrorMessage } from "../settings/mcpApps/mcpAppApi";
import { useMcpAccountModelFlag } from "../settings/mcpApps/accountModel/useMcpModelRead";
import { McpOAuthWaitingBanner } from "../settings/mcpApps/McpOAuthWaitingBanner";
import { useMcpOAuthSignIn } from "../settings/mcpApps/useMcpOAuthSignIn";
import type { McpOAuthOutcome } from "../settings/mcpApps/useMcpOAuthSignIn";
import { CommittedByLine } from "./actionCardCommon";
import { postKeepalive } from "./actionCardKeepaliveExecute";
import { useQuestionAddresseeName } from "./questionCardAddressee";
import { QuestionSubmitStatus, QuestionSubmittedUndo } from "./QuestionSubmittedUndo";
import { useUndoableSubmit } from "./questionSubmitUndo";

type ConnectAction = Extract<ActionCardMetadata["action"], { type: "integration:connect_mcp" }>;

interface McpAccountRequestAccount { connectionId: string; name: string | null; label: string | null }

interface Subject {
  app: { id: string; name: string };
  agent: { id: string; name: string };
  agentIsYours: boolean;
  /** Null: no live person owns the Agent. */
  agentOwner: { userId: string; displayName: string | null } | null;
}

/**
 * What a press of Use my account answered. `tools.readOnlyCount` is never read: it is the App's own
 * unchecked claim (Tenny, #wg-apps-ux:#49), so only the total is shown.
 */
type McpAccountRequestUse =
  | (Subject & { outcome: "granted"; account: McpAccountRequestAccount | null })
  | (Subject & { outcome: "confirm"; accounts: McpAccountRequestAccount[]; toolCount: number })
  | (Subject & { outcome: "sign_in" })
  /**
   * #wg-apps-ux:#61: the Agent can't be given this person's account (the settings page's rule); nothing was
   * written and the card stays open. Any string: a reason this build doesn't know reads in general words.
   */
  | (Subject & { outcome: "not_given"; reason: string });

/** The addressee's own view of the card (GET /mcp/account-requests/:id). */
interface McpAccountRequestView extends Subject {
  myAnswer: "granted" | "declined" | null;
  account: McpAccountRequestAccount | null;
  stopAsking: boolean;
}

type Confirm = Extract<McpAccountRequestUse, { outcome: "confirm" }>;

/** The answer this viewer knows of: from their own press, or read back. */
type Answer = { kind: "granted"; account: McpAccountRequestAccount | null } | { kind: "declined"; stopAsking: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";

function parseAccount(value: unknown): McpAccountRequestAccount | null {
  if (!isRecord(value) || typeof value.connectionId !== "string") return null;
  return {
    connectionId: value.connectionId,
    name: typeof value.name === "string" ? value.name : null,
    label: typeof value.label === "string" ? value.label : null,
  };
}

function parseSubject(data: Record<string, unknown>): Subject | null {
  const { app, agent, agentIsYours, agentOwner } = data;
  if (!isRecord(app) || typeof app.id !== "string" || typeof app.name !== "string") return null;
  if (!isRecord(agent) || typeof agent.id !== "string" || typeof agent.name !== "string") return null;
  if (typeof agentIsYours !== "boolean") return null;
  const owner = isRecord(agentOwner) && typeof agentOwner.userId === "string" && isNullableString(agentOwner.displayName ?? null)
    ? { userId: agentOwner.userId, displayName: (agentOwner.displayName as string | null | undefined) ?? null }
    : null;
  return { app: { id: app.id, name: app.name }, agent: { id: agent.id, name: agent.name }, agentIsYours, agentOwner: owner };
}

/** A press's answer, or null for anything this build doesn't know (an unknown outcome reads as a failed press). */
function parseUse(data: unknown): McpAccountRequestUse | null {
  if (!isRecord(data)) return null;
  const subject = parseSubject(data);
  if (!subject) return null;
  switch (data.outcome) {
    case "granted":
      return { ...subject, outcome: "granted", account: parseAccount(data.account) };
    case "sign_in":
      return { ...subject, outcome: "sign_in" };
    case "not_given":
      return { ...subject, outcome: "not_given", reason: typeof data.reason === "string" ? data.reason : "" };
    case "confirm": {
      if (!Array.isArray(data.accounts) || !isRecord(data.tools) || typeof data.tools.count !== "number") return null;
      const accounts = data.accounts.map(parseAccount);
      if (accounts.some((account) => account === null)) return null;
      return { ...subject, outcome: "confirm", accounts: accounts as McpAccountRequestAccount[], toolCount: data.tools.count };
    }
    default:
      return null;
  }
}

function parseView(data: unknown): McpAccountRequestView | null {
  if (!isRecord(data)) return null;
  const subject = parseSubject(data);
  if (!subject) return null;
  const myAnswer = data.myAnswer === "granted" || data.myAnswer === "declined" ? data.myAnswer : null;
  return { ...subject, myAnswer, account: parseAccount(data.account), stopAsking: data.stopAsking === true };
}

/** Past the card's own deadline (`expiresAt`, 24 h): evaluated on render, display only, as isActionCardShownExpired. */
function isPastDeadline(action: { expiresAt?: string } | null, now: number = Date.now()): boolean {
  const deadline = action?.expiresAt ? Date.parse(action.expiresAt) : NaN;
  return Number.isFinite(deadline) && now > deadline;
}

/** Why a press gave nothing, by the server's reason; one this build doesn't know reads in general words. */
const NOT_GIVEN_MESSAGES = {
  uses_another_personal_account: "actionCard.mcpAccountRequest.notGiven.usesAnotherPersonalAccount",
  app_off_for_agent: "actionCard.mcpAccountRequest.notGiven.appOffForAgent",
  excluded_by_admin: "actionCard.mcpAccountRequest.notGiven.excludedByAdmin",
} as const;
const notGivenMessageId = (reason: string) => (Object.hasOwn(NOT_GIVEN_MESSAGES, reason)
  ? NOT_GIVEN_MESSAGES[reason as keyof typeof NOT_GIVEN_MESSAGES]
  : "actionCard.mcpAccountRequest.notGiven.other");

const requestPath = (messageId: string) => `/mcp/account-requests/${messageId}`;
const statusOf = (err: unknown) => (err as { response?: { status?: unknown } } | null)?.response?.status;

/** The frame's part of an addressed connect card; `addressed` false: any other card, which this leaves alone. */
export interface McpAccountRequestCard {
  addressed: boolean;
  /** The title for everyone but the person asked ("{agent} wants to use {person}'s {app} account"); null: the server's. */
  title: string | null;
  /** Ended unanswered: past the card's own deadline, or the server said so (410). */
  expired: boolean;
  /** The header's state word: Answered, whatever the answer; null: the frame's own. */
  status: { variant: "muted"; label: string } | null;
  /** The line under the title; undefined: the frame's own. */
  headerLine: ReactNode | undefined;
  /** Under the body, for the person asked while the card is open: the line, the buttons, a sign-in in progress and the confirm step. */
  body: ReactNode;
}

/** How a refused press reads: null when the card itself now shows why (expired, not this viewer's, answered). */
type Refused = (err: unknown) => Promise<string | null>;

/**
 * The cheap part every action card runs (state, words); the addressee's own requests, buttons, sign-in
 * and dialog are McpAccountRequestActions, mounted only for them while the card waits on them.
 */
export function useMcpAccountRequestCard({ messageId, metadata, card, viewerId, canOperateCard, sourceReadOnly, setError }: {
  messageId: string;
  metadata: ActionCardMetadata;
  /** The card as served: its title's Agent and App, and the name the server had for the person asked. */
  card: ActionCardRenderedCard;
  viewerId: string | undefined;
  canOperateCard: boolean;
  /** Another server's copy: nothing is read or pressed from here. */
  sourceReadOnly: boolean;
  /** The frame's error line (a press that failed and may be tried again). */
  setError: (error: string | null) => void;
}): McpAccountRequestCard {
  const { formatMessage } = useIntl();
  // The account model retires this card's writes: it reads as a plain connect card, which points at the App's 账号
  // (McpConnectCardSlot); the §5 request card replaces both.
  const accountModel = useMcpAccountModelFlag();
  const action: ConnectAction | null = !accountModel && metadata.action.type === "integration:connect_mcp" && metadata.action.addressee ? metadata.action : null;
  const addresseeId = action?.addressee?.userId.toLowerCase() ?? null;
  const viewerIsAsked = addresseeId !== null && addresseeId === viewerId?.toLowerCase();
  const isAddressee = viewerIsAsked && !sourceReadOnly;
  const storeAgent = useAgentStore((state) => (action ? state.agents.find((candidate) => candidate.id === action.agentId) ?? null : null));

  const [view, setView] = useState<McpAccountRequestView | null>(null);
  /** 404: the server says the card isn't this viewer's to answer. */
  const [notMine, setNotMine] = useState(false);
  /** This viewer's own press, until the server's view says what it recorded. */
  const [pressedAnswer, setPressedAnswer] = useState<Answer | null>(null);
  /** 410 from a press. */
  const [expiredByServer, setExpiredByServer] = useState(false);
  const [stopping, setStopping] = useState(false);
  /** What the server last said about the App and the Agent, for words after the dialog closed. */
  const subjectRef = useRef<Subject | null>(null);
  /** Only the latest read is kept: an older one that answers late is dropped. */
  const readSeqRef = useRef(0);

  const read = useCallback(async () => {
    const seq = ++readSeqRef.current;
    try {
      const { data } = await api.get(requestPath(messageId));
      const parsed = parseView(data);
      if (parsed && seq === readSeqRef.current) {
        subjectRef.current = parsed;
        setView(parsed);
      }
      return parsed;
    } catch (err) {
      if (statusOf(err) === 404 && seq === readSeqRef.current) setNotMine(true);
      return null;
    }
  }, [messageId]);
  // Only the person asked reads it (anyone else gets a 404); again when the card's state changes.
  const asksViewer = action !== null && isAddressee;
  useEffect(() => {
    if (!asksViewer) return;
    void read();
  }, [asksViewer, metadata.state, read]);

  const viewAnswer: Answer | null = view?.myAnswer === "granted"
    ? { kind: "granted", account: view.account }
    : view?.myAnswer === "declined" ? { kind: "declined", stopAsking: view.stopAsking } : null;
  // The server's record wins once it has one (a grant from another device stays a grant); "stop asking"
  // pressed here holds until a read after it says so too.
  const answer: Answer | null = viewAnswer
    ? (viewAnswer.kind === "declined" && pressedAnswer?.kind === "declined"
      ? { kind: "declined", stopAsking: viewAnswer.stopAsking || pressedAnswer.stopAsking }
      : viewAnswer)
    : pressedAnswer;
  const answered = metadata.state === "executed" || answer !== null;
  const pastDeadline = isPastDeadline(action);
  const expired = action !== null && !answered && metadata.state === "prepared" && (pastDeadline || expiredByServer);

  const served = servedNames(card);
  const personName = useQuestionAddresseeName(metadata, served.person);
  const agentName = storeAgent?.displayName || storeAgent?.name || view?.agent.name || served.agent || formatMessage({ id: "message.author.agentFallback" });

  /** A refused press: 410 ends the card here, 404 takes the buttons away, 409 re-reads; the words are the server's (or local for an App turned off). */
  const refused = useCallback<Refused>(async (err) => {
    const status = statusOf(err);
    if (status === 410) { setExpiredByServer(true); return null; }
    if (status === 404) { setNotMine(true); return null; }
    if (status === 409) {
      const code = refusalCodeOf((err as { response?: { data?: unknown } }).response?.data);
      const again = await read();
      if (again?.myAnswer) return null;
      // Picks local words only; what the card does doesn't depend on it.
      const subject = again ?? subjectRef.current;
      if (code === "MCP_ACCOUNT_REQUEST_APP_DISABLED" && subject) {
        return formatMessage({ id: "actionCard.mcpAccountRequest.appDisabled" }, { app: subject.app.name });
      }
    }
    return mcpAppErrorMessage(err, formatMessage);
  }, [formatMessage, read]);

  /** A press here answered: shown at once, then read back so the server's record has the last word. */
  const pressed = useCallback((pressedNow: Answer, subject?: Subject) => {
    if (subject) subjectRef.current = subject;
    setPressedAnswer(pressedNow);
    void read();
  }, [read]);

  const stopAsking = useCallback(async () => {
    setStopping(true);
    try {
      await api.post(`${requestPath(messageId)}/decline`, { stopAsking: true });
      pressed({ kind: "declined", stopAsking: true });
    } catch (err) {
      const text = await refused(err);
      // On a settled, folded card: a toast, as a press that may be tried again (DS Cards in messages).
      if (text) toast.error(text);
    } finally {
      setStopping(false);
    }
  }, [messageId, pressed, refused]);
  const stopAskingClick = useCallback(() => { void stopAsking(); }, [stopAsking]);

  if (!action) return NONE;

  const accountName = (account: McpAccountRequestAccount | null) => account?.label?.trim() || account?.name?.trim() || null;
  let headerLine: ReactNode | undefined;
  if (expired) {
    headerLine = formatMessage({ id: "actionCard.mcpAccountRequest.expired" });
  } else if (answered && isAddressee && answer) {
    if (answer.kind === "granted") {
      const name = accountName(answer.account);
      headerLine = name
        ? formatMessage({ id: "actionCard.mcpAccountRequest.granted" }, { agent: agentName, account: name })
        : formatMessage({ id: "actionCard.mcpAccountRequest.grantedNoAccount" }, { agent: agentName });
    } else if (answer.stopAsking) {
      headerLine = formatMessage({ id: "actionCard.mcpAccountRequest.skippedStopAsking" });
    } else if (pastDeadline || expiredByServer) {
      // The server takes "stop asking" only while the card lasts.
      headerLine = formatMessage({ id: "actionCard.mcpAccountRequest.skippedShort" });
    } else {
      headerLine = formatMessage({ id: "actionCard.mcpAccountRequest.skipped" }, {
        link: (chunks: ReactNode[]) => (
          <TextLink key="stop" variant="strong" nativeButton={false} disabled={stopping} onClick={stopAskingClick} data-testid="mcp-request-stop-asking">
            {chunks}
          </TextLink>
        ),
      });
    }
  } else if (answered) {
    // Everyone else, and the person asked before their answer is read: the same "Answered by {name}" whatever it was.
    headerLine = metadata.executedByUserName ? <CommittedByLine metadata={metadata} /> : null;
  }

  // The person asked, while the card waits on them: the line, the two buttons and what they open.
  const open = isAddressee && canOperateCard && !notMine && !answered && !expired && metadata.state === "prepared";
  return {
    addressed: true,
    title: viewerIsAsked || personName === null ? null : served.app
      ? formatMessage({ id: "actionCard.mcpAccountRequest.titleOthers" }, { agent: agentName, person: personName, app: served.app })
      : formatMessage({ id: "actionCard.mcpAccountRequest.titleOthersNoApp" }, { agent: agentName, person: personName }),
    expired,
    status: answered ? { variant: "muted", label: formatMessage({ id: "actionCard.mcpAccountRequest.status.answered" }) } : null,
    headerLine,
    body: open ? (
      <McpAccountRequestActions
        messageId={messageId}
        appId={action.mcpServerId}
        agentName={agentName}
        read={read}
        refused={refused}
        onAnswered={pressed}
        setError={setError}
      />
    ) : null,
  };
}

/**
 * What the served card names: the Agent (its title's reference), the App (its title's param) and the
 * person asked (the "Asked of {person}" line's reference), each as the server had them.
 */
function servedNames(card: ActionCardRenderedCard): { agent?: string; app?: string; person?: string } {
  const title = typeof card.title === "object" ? card.title : null;
  const agent = title?.params?.agent;
  const app = title?.params?.app;
  const askedOf = Object.values(card.spec.elements).find((node) => node.type === "Text" && typeof node.props.text !== "string" && node.props.text.key === "actionCard.mcpAccountRequest.askedOf");
  const person = askedOf?.type === "Text" && typeof askedOf.props.text !== "string" ? askedOf.props.text.params?.person : undefined;
  return {
    ...(typeof agent === "object" && agent.fallback ? { agent: agent.fallback } : {}),
    ...(typeof app === "string" && app.trim() ? { app: app.trim() } : {}),
    ...(typeof person === "object" && person.fallback ? { person: person.fallback } : {}),
  };
}

const NONE: McpAccountRequestCard = { addressed: false, title: null, expired: false, status: null, headerLine: undefined, body: null };

/**
 * The person asked, while the card waits on them: the card's line, Not now and Use my account, the
 * sign-in in progress and the confirm step. Mounted only for them, so no other card listens for
 * sign-ins or reads the request.
 */
function McpAccountRequestActions({ messageId, appId, agentName, read, refused, onAnswered, setError }: {
  messageId: string;
  appId: string;
  agentName: string;
  read: () => Promise<McpAccountRequestView | null>;
  refused: Refused;
  onAnswered: (answer: Answer, subject?: Subject) => void;
  setError: (error: string | null) => void;
}) {
  const { formatMessage } = useIntl();
  const [busy, setBusy] = useState<"use" | "decline" | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  /** Why the last press gave nothing (`not_given`): a neutral note, not an error; the next press clears it. */
  const [notGiven, setNotGiven] = useState<string | null>(null);
  const sayNotGiven = useCallback((reason: string) => {
    setNotGiven(formatMessage({ id: notGivenMessageId(reason) }, { agent: agentName }));
  }, [agentName, formatMessage]);

  const handleOAuthOutcome = useCallback((outcome: McpOAuthOutcome) => {
    if (outcome.kind === "connected") {
      setError(null);
      // The callback recorded the grant on the card: read it back for the account's name.
      void read();
      return;
    }
    setError(formatMessage({
      id: outcome.kind === "expired"
        ? "settings.mcpApp.connections.signInExpired"
        : outcome.kind === "closed" ? "settings.mcpApp.connections.signInWindowClosed" : "agent.mcpApps.drawer.signInFailed",
    }));
  }, [formatMessage, read, setError]);
  const handleStartError = useCallback((err: unknown) => {
    if (err instanceof UnexpectedOutcome) {
      setError(formatMessage({ id: "settings.mcpApp.error.generic" }));
      return;
    }
    void refused(err).then((text) => { if (text) setError(text); });
  }, [formatMessage, refused, setError]);
  const { start, cancel, openSignInPage, blocked, waiting, inBrowser, starting } = useMcpOAuthSignIn({
    appId,
    onOutcome: handleOAuthOutcome,
    onStartError: handleStartError,
    onLateResult: () => { void read(); },
  });
  // Leaving the card (scroll-away unmount, channel switch, answered) ends a sign-in in progress.
  useEffect(() => cancel, [cancel]);

  const signInBody = useCallback((subject: Subject) => ({
    kind: "personal" as const,
    name: subject.app.name,
    makeDefault: false,
    intent: { agentIds: [subject.agent.id], actionCardMessageId: messageId },
  }), [messageId]);

  const use = useCallback(async () => {
    setError(null);
    setNotGiven(null);
    setBusy("use");
    try {
      const { data } = await api.post(`${requestPath(messageId)}/use`, {});
      const outcome = parseUse(data);
      if (!outcome) {
        setError(formatMessage({ id: "settings.mcpApp.error.generic" }));
      } else if (outcome.outcome === "granted") {
        onAnswered({ kind: "granted", account: outcome.account }, outcome);
      } else if (outcome.outcome === "not_given") {
        sayNotGiven(outcome.reason);
      } else if (outcome.outcome === "confirm") {
        setPicked(outcome.accounts.length === 1 ? outcome.accounts[0]!.connectionId : null);
        setConfirm(outcome);
      } else {
        // Not in the click any more: a browser that blocks the window gets the banner's Open sign-in page.
        void start(signInBody(outcome));
      }
    } catch (err) {
      const text = await refused(err);
      if (text) setError(text);
    } finally {
      setBusy(null);
    }
  }, [formatMessage, messageId, onAnswered, refused, sayNotGiven, setError, signInBody, start]);

  // Not now waits QUESTION_SUBMIT_UNDO_MS for an Undo, as every answer on a card does (DS Cards in messages,
  // "Undo after an answer"); leaving the page sends it at once, as a request that outlives the page. Use my
  // account doesn't wait (Kirby, #wg-apps-ux:#52): the server decides at the press whether a confirm step or a
  // sign-in follows, that step is the chance to stop, and a grant is taken back in App authorizations.
  const sendNotNow = useCallback(async (_notNow: true, leaving: boolean) => {
    setError(null);
    setBusy("decline");
    try {
      const path = `${requestPath(messageId)}/decline`;
      if (leaving) await postKeepalive(path, {}, () => api.post(path, {}));
      else await api.post(path, {});
      onAnswered({ kind: "declined", stopAsking: false });
    } catch (err) {
      const text = await refused(err);
      if (text) setError(text);
    } finally {
      setBusy(null);
    }
  }, [messageId, onAnswered, refused, setError]);
  const notNowWait = useUndoableSubmit(sendNotNow, true, true);
  const actionsRef = useRef<HTMLDivElement>(null);
  const notNowRef = useRef<HTMLButtonElement>(null);

  const useClick = useCallback(() => { void use(); }, [use]);
  const startNotNow = notNowWait.start;
  const notNowClick = useCallback(() => { setError(null); setNotGiven(null); startNotNow(true); }, [setError, startNotNow]);
  const closeConfirm = useCallback(() => setConfirm(null), []);

  /** The confirm step's button: the chosen account, or (none yet, someone else's Agent) confirmed, then the sign-in. */
  const confirmUse = useCallback(async () => {
    if (!confirm) return;
    if (confirm.accounts.length === 0) {
      // The window opens in this click; the confirmed press decides what it loads.
      await start(signInBody(confirm), async () => {
        const { data } = await api.post(`${requestPath(messageId)}/use`, { confirmed: true });
        const outcome = parseUse(data);
        if (outcome?.outcome !== "sign_in") throw new UnexpectedOutcome();
        return outcome.app.id;
      });
      return;
    }
    if (!picked) return;
    let outcome: McpAccountRequestUse | null;
    try {
      const { data } = await api.post(`${requestPath(messageId)}/use`, { connectionId: picked });
      outcome = parseUse(data);
    } catch (err) {
      // Expired, not this viewer's, or answered: the card shows it and the dialog closes. Anything else stays in the dialog.
      const text = await refused(err);
      if (text) throw new Error(text);
      return;
    }
    if (outcome?.outcome === "not_given") {
      // Nothing was given: the dialog closes and the card, still open, says why.
      sayNotGiven(outcome.reason);
      return;
    }
    if (outcome?.outcome !== "granted") throw new Error(formatMessage({ id: "settings.mcpApp.error.generic" }));
    onAnswered({ kind: "granted", account: outcome.account }, outcome);
  }, [confirm, formatMessage, messageId, onAnswered, picked, refused, sayNotGiven, signInBody, start]);

  const signingIn = waiting || starting;
  return (
    <>
      <div className="mt-2">
        <CardText tone="muted" mono={false} inRow={false} data-mcp-request-line="">
          {formatMessage({ id: "actionCard.mcpAccountRequest.line" }, { agent: agentName })}
        </CardText>
      </div>
      {waiting ? (
        <div className="mt-2">
          <McpOAuthWaitingBanner blocked={blocked} inBrowser={inBrowser} onOpenSignInPage={openSignInPage} onCancel={cancel} data-testid="mcp-request-oauth-waiting" />
        </div>
      ) : null}
      <QuestionSubmitStatus waiting={notNowWait.waiting} said="skipped" />
      <MessageActionCardActions ref={actionsRef} data-action-card-stack="actions">
        {notGiven && !notNowWait.waiting ? (
          // Not an error: nothing changed and the card stays open (DS Cards in messages: a refusal is neutral).
          <MessageActionCardActionsNote role="status" data-mcp-request-not-given="">
            {helperText(notGiven, { why: "recovery", about: "account request" })}
          </MessageActionCardActionsNote>
        ) : null}
        {notNowWait.waiting ? (
          <QuestionSubmittedUndo said="skipped" onUndo={notNowWait.undo} scope={actionsRef} returnFocus={notNowRef} />
        ) : (
          <>
            <Button
              ref={notNowRef}
              type="button"
              size="md"
              variant="ghost"
              className="max-w-full"
              disabled={busy !== null || signingIn}
              loading={busy === "decline"}
              onClick={notNowClick}
              data-action-card-frame-button="mcp-request-not-now"
            >
              {formatMessage({ id: busy === "decline" ? "actionCard.busy.working" : "actionCard.mcpAccountRequest.notNow" })}
            </Button>
            <Button
              type="button"
              size="md"
              variant="outline"
              className="max-w-full"
              disabled={busy !== null || signingIn}
              loading={busy === "use"}
              onClick={useClick}
              data-action-card-frame-button="mcp-request-use"
            >
              {formatMessage({ id: busy === "use" ? "actionCard.busy.working" : "actionCard.mcpAccountRequest.use" })}
            </Button>
          </>
        )}
      </MessageActionCardActions>
      {confirm ? (
        <McpAccountRequestConfirmDialog confirm={confirm} picked={picked} onPick={setPicked} onConfirm={confirmUse} onClose={closeConfirm} />
      ) : null}
    </>
  );
}

/** The confirmed press didn't answer `sign_in`: the sign-in window closes and the press reads as failed. */
class UnexpectedOutcome extends Error {
  constructor() {
    super("unexpected account request outcome");
    this.name = "UnexpectedOutcome";
  }
}

/**
 * The confirm step (Raft's dialog; a sheet on a phone): someone else's Agent names its owner, the
 * account and the tools; the person's own Agent with several accounts chooses one. With no account
 * yet (someone else's Agent), its button signs in.
 */
function McpAccountRequestConfirmDialog({ confirm, picked, onPick, onConfirm, onClose }: {
  confirm: Confirm;
  picked: string | null;
  onPick: (connectionId: string) => void;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const { formatMessage } = useIntl();
  const unnamed = formatMessage({ id: "settings.mcpApp.connections.unnamed" });
  const accountTitle = (account: McpAccountRequestAccount) => account.label?.trim() || account.name?.trim() || unnamed;
  const app = confirm.app.name;
  const agent = confirm.agent.name;
  const choose = confirm.accounts.length > 1;
  const handlePick = useCallback((value: unknown) => onPick(value as string), [onPick]);
  const title = confirm.agentIsYours
    ? formatMessage({ id: "actionCard.mcpAccountRequest.confirm.chooseTitle" }, { agent })
    : formatMessage({ id: "actionCard.mcpAccountRequest.confirm.title" }, { agent, app });
  const headingId = "mcp-request-confirm-accounts";
  return (
    <ConfirmDialog
      title={title}
      plainMessage
      narrow="sheet"
      confirmVariant="primary"
      confirmTestId="mcp-request-confirm"
      confirmDisabled={confirm.accounts.length > 0 && !picked}
      confirmLabel={confirm.accounts.length === 0
        ? formatMessage({ id: "actionCard.mcp.accounts.signIn" }, { app })
        : formatMessage({ id: "actionCard.mcpAccountRequest.use" })}
      onConfirm={onConfirm}
      onClose={onClose}
      message={(
        <div className="stack-y-3" data-testid="mcp-request-confirm-body">
          {confirm.agentIsYours ? null : (
            <p>
              {confirm.agentOwner
                ? formatMessage({ id: "actionCard.mcpAccountRequest.confirm.owner" }, { agent, owner: confirm.agentOwner.displayName || formatMessage({ id: "actionCard.person.someone" }) })
                : formatMessage({ id: "actionCard.mcpAccountRequest.confirm.noOwner" })}
            </p>
          )}
          {choose ? (
            <>
              <p id={headingId} className="sr-only">{formatMessage({ id: "actionCard.mcpAccountRequest.confirm.accounts" }, { app })}</p>
              <RadioGroup value={picked ?? ""} onValueChange={handlePick} aria-labelledby={headingId} className="gap-2" data-testid="mcp-request-confirm-accounts">
                {confirm.accounts.map((account) => (
                  <label key={account.connectionId} className="flex items-start gap-2">
                    <RadioGroupItem value={account.connectionId} aria-label={accountTitle(account)} className="mt-0.5 shrink-0" />
                    <span className="min-w-0 break-words font-bold text-foreground">{accountTitle(account)}</span>
                  </label>
                ))}
              </RadioGroup>
            </>
          ) : confirm.accounts.length === 1 ? (
            <p>{formatMessage({ id: "actionCard.mcpAccountRequest.confirm.account" }, { account: accountTitle(confirm.accounts[0]!) })}</p>
          ) : null}
          {confirm.toolCount > 0 ? (
            <p>{formatMessage({ id: "actionCard.mcpAccountRequest.confirm.tools" }, { count: confirm.toolCount, app })}</p>
          ) : null}
          <p>{formatMessage({ id: "actionCard.mcpAccountRequest.confirm.takeBack" })}</p>
        </div>
      )}
    />
  );
}
