import { AvatarBadge, Badge, Button, Card, CardContent, CardTitle, Skeleton, Status, Text } from "@botiverse/raft-ui";
import { Ellipsis } from "@botiverse/raft-ui/wip";
import type { AvatarBadgeOffset } from "@botiverse/raft-ui";
import { useCallback, useId } from "react";
import type { ReactNode } from "react";
import { Check, TriangleAlert } from "lucide-react";
import { useIntl } from "react-intl";
import { ConnectedAppLogo } from "../../components/settings/ConnectedAppLogo";
import { SkeletonTextBar } from "../../components/ui/Skeleton";
import { SKELETON_BUTTON_MD_CLASS } from "../../components/ui/skeletonBoxes";
import type { MessageId } from "../../i18n/messages/en";
import { appCardSourceParts } from "./appCardSource";
import type { AppCardState, AppCardStep, AppView } from "./appView";
import { MCP_APP_REASON_COPY, MCP_APP_REASON_STEP_LABEL } from "./mcpAppStatusReason";

/**
 * One App as a card, drawn from an `AppView` (`appView.ts`): the logo, the
 * name (with Official for Raft's own), two lines of description, one line
 * that says where it came from, and at most one button. The whole card opens
 * the App's detail. Presentational: every press is a callback, and a button
 * the caller passes no callback for is not drawn (a member's view); without
 * `onOpen` the card is not a button at all (nothing opens for this viewer).
 *
 * - `variant="yours"`: an App this Server has. A state (`AppView.state`)
 *   says itself in place of the source line and marks the logo (a connected
 *   service turned off has no mark), and its step for this viewer
 *   (`AppView.step`) is the button. A state with no step is text only, its
 *   mark grey (v33 R31: the fix button carries the warning).
 * - `variant="discover"`: a listing. Add, or Added once this Server has it;
 *   no state. Add opens a dialog, which says what fails.
 *
 * The card never names an App type, never says reviewed or unreviewed, and
 * shows no address: the source line is who made or listed it.
 */

/** A state that needs someone: the ones a card offers a step for. */
export type AppCardAction = Exclude<AppCardState, "normal">;

export interface AppCardProps {
  app: AppView;
  variant?: "yours" | "discover";
  /**
   * Who made an internal App ("Built in-house · by {name}"): the caller
   * resolves `app.createdByUserId`. Without it the line says "Built in-house".
   */
  creatorName?: string | null;
  /**
   * The card itself: opens the App's detail. Leave it out when nothing opens
   * for this viewer: the card is then plain, with no cover button.
   */
  onOpen?: (app: AppView) => void;
  /**
   * The state's step (`AppView.step`: Review, Sign in again, Add key, …).
   * Leave it out for a viewer who can't act: the state still shows, with no
   * button.
   */
  onAction?: (state: AppCardAction, app: AppView) => void;
  /** Discover's Add. Leave it out for a viewer who can't add Apps. */
  onAdd?: (app: AppView) => void;
  /**
   * The App whose details are open beside the list: the card shows selected (raft-design States, "Selected:
   * content": `info-soft`, no hover) and its cover button is the current one.
   */
  selected?: boolean;
  /** Which App the card is, as the open details name it (`data-app-key`): where focus goes back when they close. */
  appKey?: string;
  /** The App's ⋮ (AppCardMenu: Add to / Remove from navigation bar), after the card's button. */
  menu?: ReactNode;
  testId?: string;
}

function statusTextId(state: AppCardAction): MessageId {
  return state === "updateNeedsApproval" ? "apps.card.statusUpdateNeedsApproval" : MCP_APP_REASON_COPY[state].status;
}

/** Who fixes it, for a viewer the state gives no step (a member; #wg-apps-ux:#58 mcp-13): null for none. */
function waitingTextId(state: AppCardAction, viewerStep: AppCardStep | null): MessageId | null {
  return state === "updateNeedsApproval" || viewerStep !== null ? null : MCP_APP_REASON_COPY[state].waiting;
}

function stepLabelId(step: AppCardStep): MessageId {
  return step === "review" ? "apps.card.actionReview" : MCP_APP_REASON_STEP_LABEL[step];
}

/** The mark on the logo: an update to approve keeps today's pink; a reason is orange with a step, grey without. */
type AppCardMark = "accent" | "warning" | "muted";

function markOf(state: AppCardAction, hasStep: boolean): AppCardMark | null {
  if (state === "updateNeedsApproval") return "accent";
  if (!MCP_APP_REASON_COPY[state].mark) return null;
  return hasStep ? "warning" : "muted";
}

// The card's parts, shared with its skeleton. The card is its own container:
// under 360px of card the button takes a line of its own under the text, so
// the name keeps the card's width on a phone.
const CARD_CLASS = "@container/app-card relative";
// The card shows its cover button's hover, press and focus (as a Marketplace
// card with a control on it, MarketplaceListingRow).
const CARD_OPEN_STATES_CLASS = "has-[[data-app-card-open]:hover]:overlay-subtle has-[[data-app-card-open]:active]:overlay-medium has-[[data-app-card-open]:focus-visible]:shadow-focus";
// Open beside the list: selected, info-soft with no hover (as the Members tile and the Computers rack's open card);
// its focus ring stays.
const CARD_SELECTED_CLASS = "bg-info-soft has-[[data-app-card-open]:focus-visible]:shadow-focus";
const CARD_GRID_CLASS = "grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 @[360px]/app-card:grid-cols-[auto_minmax(0,1fr)_auto]";
const CARD_BODY_CLASS = "flex min-w-0 flex-col gap-1";
const CARD_NAME_LINE_CLASS = "flex min-w-0 items-center gap-2";
// Two lines, always: a short description keeps the card's height.
const CARD_DESCRIPTION_CLASS = "h-[2lh]";
const CARD_SOURCE_LINE_CLASS = "min-h-[1lh]";
const CARD_TRAILING_CLASS = "relative col-start-2 flex min-w-0 items-center @[360px]/app-card:col-start-3 @[360px]/app-card:row-start-1";
// A ⋮ with no button beside it stays at the card's top right at every width: an icon takes no line of its own
// under the text (#wg-apps-ux audit list-14), so the card keeps its height on a phone.
const CARD_GRID_MENU_ONLY_CLASS = "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2";
const CARD_TRAILING_MENU_ONLY_CLASS = "relative col-start-3 row-start-1 flex items-center";

/** The dot's centre on the logo's top-right corner (DS ListRow › States). */
const TOP_RIGHT: AvatarBadgeOffset = ["100%", 0];

/**
 * The mark on the logo of an App whose state shows (`markOf`). Its shape and
 * colours are one decision, kept here. Decorative: the card's status line
 * says the state in words.
 */
function AppCardAttentionDot({ mark }: { mark: AppCardMark }) {
  return (
    <AvatarBadge
      offset={TOP_RIGHT}
      data-testid="app-card-attention-dot"
      data-mark={mark}
      render={<Status aria-hidden="true" variant={mark} size="sm" />}
    />
  );
}

export function AppCard({ app, variant = "yours", creatorName, onOpen, onAction, onAdd, selected = false, appKey, menu = null, testId }: AppCardProps) {
  const { formatMessage } = useIntl();
  const nameId = useId();
  const lineId = useId();
  const buttonId = useId();
  const handleOpen = useCallback(() => onOpen?.(app), [app, onOpen]);
  // A listing has no state of its own to show.
  const action: AppCardAction | null = variant === "yours" && app.state !== "normal" ? app.state : null;
  const handleAction = useCallback(() => {
    if (action) onAction?.(action, app);
  }, [action, app, onAction]);
  const handleAdd = useCallback(() => onAdd?.(app), [app, onAdd]);
  const source = appCardSourceParts(app, creatorName, formatMessage).join(" · ");
  const statusLine = (state: AppCardAction): string => {
    const waiting = waitingTextId(state, app.step);
    const status = formatMessage({ id: statusTextId(state) });
    return waiting ? `${status} · ${formatMessage({ id: waiting })}` : status;
  };

  let trailing = null;
  const step = action && onAction ? app.step : null;
  const mark = action ? markOf(action, step !== null) : null;
  if (step) {
    trailing = (
      // Named by its label and the App: "Sign in again Notion".
      <Button id={buttonId} aria-labelledby={`${buttonId} ${nameId}`} type="button" variant="default" size="md" onClick={handleAction} data-testid="app-card-action">
        <TriangleAlert aria-hidden="true" size={14} />
        {formatMessage({ id: stepLabelId(step) })}
      </Button>
    );
  } else if (variant === "discover" && app.added) {
    trailing = (
      <Text.Sans size="caption" variant="note" render={<span />} className="inline-flex items-center gap-1" data-testid="app-card-added">
        <Check aria-hidden="true" size={14} />
        {formatMessage({ id: "apps.card.added" })}
      </Text.Sans>
    );
  } else if (variant === "discover" && onAdd) {
    trailing = (
      <Button
        id={buttonId}
        aria-labelledby={`${buttonId} ${nameId}`}
        type="button"
        variant="default"
        size="md"
        onClick={handleAdd}
        data-testid="app-card-add"
      >
        {formatMessage({ id: "apps.card.add" })}
      </Button>
    );
  }

  const menuOnly = trailing === null && menu !== null;

  return (
    <Card
      className={selected ? `${CARD_CLASS} ${CARD_SELECTED_CLASS}` : onOpen ? `${CARD_CLASS} ${CARD_OPEN_STATES_CLASS}` : CARD_CLASS}
      data-testid={testId}
      data-state={action ?? "normal"}
      data-app-key={appKey}
      data-selected={selected ? "" : undefined}
    >
      {/* A button can't hold a button: this one, named after the App, covers
          the card and opens it; the card's own button sits above it. The text
          lets the pointer through to it. */}
      {onOpen ? (
        <button
          type="button"
          aria-label={app.name}
          aria-describedby={lineId}
          onClick={handleOpen}
          aria-current={selected ? "true" : undefined}
          data-app-card-open
          className="absolute inset-0 rounded-[inherit] outline-none"
        />
      ) : null}
      <CardContent className={`pointer-events-none ${menuOnly ? CARD_GRID_MENU_ONLY_CLASS : CARD_GRID_CLASS}`}>
        <span className="relative inline-flex shrink-0">
          <ConnectedAppLogo name={app.name} logoUrl={app.logoUrl} seed={app.logoSeed} size="sm" />
          {mark ? <AppCardAttentionDot mark={mark} /> : null}
        </span>
        <div className={CARD_BODY_CLASS}>
          <div className={CARD_NAME_LINE_CLASS}>
            <CardTitle id={nameId} className="min-w-0">
              <Ellipsis tooltip={false}>{app.name}</Ellipsis>
            </CardTitle>
            {app.official ? (
              <Badge appearance="outline" className="shrink-0" data-testid="app-card-official">
                {formatMessage({ id: "apps.card.official" })}
              </Badge>
            ) : null}
          </div>
          <Text.Sans size="small" className={CARD_DESCRIPTION_CLASS} data-testid="app-card-description">
            {/* The App's one line when it wrote one, else its description (build-06). */}
            {app.summary || app.description ? <Ellipsis lines={2} tooltip={false}>{app.summary || app.description}</Ellipsis> : null}
          </Text.Sans>
          {action ? (
            // With a step the line is the warning's; without one it reads as the source line it replaces (v33 R31).
            <Text.Sans
              id={lineId}
              size="caption"
              className={step ? `${CARD_SOURCE_LINE_CLASS} font-semibold text-warning-strong` : CARD_SOURCE_LINE_CLASS}
              data-testid="app-card-status"
            >
              <Ellipsis tooltip={false}>{statusLine(action)}</Ellipsis>
            </Text.Sans>
          ) : (
            <Text.Sans id={lineId} size="caption" className={CARD_SOURCE_LINE_CLASS} data-testid="app-card-source">
              {source ? <Ellipsis tooltip={false}>{source}</Ellipsis> : null}
            </Text.Sans>
          )}
        </div>
        {trailing || menu ? <div className={`pointer-events-auto gap-1 ${menuOnly ? CARD_TRAILING_MENU_ONLY_CLASS : CARD_TRAILING_CLASS}`}>{trailing}{menu}</div> : null}
      </CardContent>
    </Card>
  );
}

/**
 * A card while its list loads: the card's own box with the logo's 35px
 * square, a bar in the name, two in the description and one in the source
 * line, and a button's box where the caller's cards will have one.
 */
export function AppCardSkeleton({ button = false }: { button?: boolean }) {
  return (
    <Card className={CARD_CLASS} aria-hidden="true" data-skeleton="" data-testid="app-card-skeleton">
      <CardContent className={CARD_GRID_CLASS}>
        <Skeleton className="size-[35px] shrink-0" />
        <div className={CARD_BODY_CLASS}>
          <div className={CARD_NAME_LINE_CLASS}>
            <CardTitle className="min-w-0 flex-1"><SkeletonTextBar className="w-32" /></CardTitle>
          </div>
          <Text.Sans size="small" render={<div />} className={CARD_DESCRIPTION_CLASS}>
            <div><SkeletonTextBar className="w-full" /></div>
            <div><SkeletonTextBar className="w-2/3" /></div>
          </Text.Sans>
          <Text.Sans size="caption" render={<div />} className={CARD_SOURCE_LINE_CLASS}>
            <SkeletonTextBar className="w-24" />
          </Text.Sans>
        </div>
        {button ? (
          <div className={CARD_TRAILING_CLASS}><Skeleton className={`w-16 ${SKELETON_BUTTON_MD_CLASS}`} /></div>
        ) : null}
      </CardContent>
    </Card>
  );
}
