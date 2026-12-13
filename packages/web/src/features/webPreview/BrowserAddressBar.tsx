import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, KeyboardEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import { ArrowLeft, ArrowRight, ArrowUpRight, RefreshCw } from "lucide-react";
import { Badge, Button, InputGroup, InputGroupAddon, InputGroupInput, PanelAction } from "@botiverse/raft-ui";
import { SiteDomain } from "@botiverse/raft-ui/wip";
import type { DesktopWebPreviewTabsBridge } from "@botiverse/raft-shared";

import Tooltip from "../../components/ui/Tooltip";
import { PaneRow } from "../../components/layout/PaneRow";
import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { BrowserSiteSettings } from "./BrowserSiteSettings";
import { useBrowserTabsStore } from "./browserTabsStore";
import type { BrowserTab } from "./browserTabsStore";
import { useIsRaftAppPage } from "./installedApps";
import { typedWebAddress, webPreviewUrl } from "./webPreviewAddress";
import { webPreviewTarget } from "./webPreviewStore";
import { openObject } from "../../workspace/openObject";
import { openerTabOf } from "./pageOpener";
import { trackWebPreviewAction } from "../../analytics/webPreview";
import { SignedInWithRaftNotice } from "../desktopBrowserSignIn/SignedInWithRaftNotice";

/**
 * The built-in browser's address row, for the tab in front. Its anatomy:
 * [Back][Forward][Reload] [field: (Site settings) (Not secure) address (Open in browser)] (signed in) (trailing).
 * (Signed in: SignedInWithRaftNotice, for a few seconds after Raft signed the page in without asking.)
 * (Open in browser: not on an installed App's page, below.)
 * What moves through the tab's history stands before the field; what acts on
 * the address shown stands inside it, at its trailing edge. Only `trailing`
 * follows the field: a page tab's ⋯ under workspace tabs (PageActionsMenu);
 * beside a conversation nothing does (its page actions are the strip's tab menu).
 *
 * The site settings (BrowserSiteSettings: the microphone and the camera of a
 * secure site, and the indicator while the page uses one) lead the field, where
 * Chrome keeps them and where sites tell people to look.
 *
 * The address reads as the site's domain (its host, bold), with no path: the
 * row says where the person is, not the whole address (DS navigation.md,
 * Where Raft isn't signed in: another site's head shows its domain); the
 * whole address is the tooltip, the field and Copy link's. The same on a
 * page of a Raft App installed on this Server (Kirby, task #419). A
 * plain-http page is marked Not secure.
 *
 * Open in browser, at the field's end, is not offered on an installed App's
 * page, as in the tab's menu (BrowserTabStrip): that App opens in Raft, where it
 * signs the person in, and the system browser isn't signed in (Copy link stays).
 *
 * Pressing the address, or an empty tab, turns it into a field:
 * Enter loads what was typed in this tab (typedWebAddress; only what the
 * view may show: http(s), not Raft's own hosts, no credentials), Escape or
 * leaving the field puts the address back. Mounted per tab (keyed by the
 * panel), so an empty tab opens with the field focused. The address field's
 * key pressed in the page (Cmd/Ctrl+L) does the same as pressing the address.
 */
export function BrowserAddressBar({ bridge, conversationId, tab, trailing }: { bridge: DesktopWebPreviewTabsBridge; conversationId: string; tab: BrowserTab; trailing?: ReactNode }) {
  const { formatMessage } = useIntl();
  const navigate = useBrowserTabsStore((s) => s.navigate);
  const raftHostnames = useRaftPermalinkHostnames();
  // Keep askedUrl actionable for Refresh and Open in browser when a first navigation is refused before commit.
  const addressUrl = tab.url ?? tab.askedUrl;
  const empty = addressUrl === null;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // The address field's key, pressed in the tab's page (the shell's shortcut table; it gave this page the keyboard
  // first): the address becomes the field, as if pressed.
  const addressFocus = useBrowserTabsStore((s) => s.addressFocus[conversationId] ?? 0);
  const [addressFocusSeen, setAddressFocusSeen] = useState(addressFocus);
  if (addressFocusSeen !== addressFocus) {
    setAddressFocusSeen(addressFocus);
    setText(addressUrl ?? "");
    setInvalid(false);
    setEditing(true);
  }
  const field = empty || editing;
  // An empty tab starts in its address field; a pressed address takes the focus as it becomes one, and a field
  // already there takes it again at the address field's key.
  useEffect(() => {
    if (!field) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [field, addressFocus]);
  const insecure = addressUrl?.startsWith("http:") ?? false;
  const appPage = useIsRaftAppPage(addressUrl);
  // The site's domain only, an App's page as another site's.
  const host = useMemo(() => webPreviewUrl(addressUrl)?.host ?? addressUrl ?? "", [addressUrl]);
  const edit = useCallback(() => {
    setText(addressUrl ?? "");
    setInvalid(false);
    setEditing(true);
  }, [addressUrl]);
  const leave = useCallback(() => {
    setEditing(false);
    setInvalid(false);
  }, []);
  const submit = useCallback((event: FormEvent) => {
    event.preventDefault();
    const typed = typedWebAddress(text);
    const target = typed ? webPreviewTarget(typed.href, raftHostnames) : null;
    if (!target) {
      setInvalid(true);
      return;
    }
    setEditing(false);
    trackWebPreviewAction("navigate", "address_bar");
    navigate(conversationId, tab.id, target.href);
  }, [conversationId, navigate, raftHostnames, tab.id, text]);
  const type = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setText(event.target.value);
    setInvalid(false);
  }, []);
  const handleFieldKey = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape") return;
    // The field's own Escape: the panel's (which closes the browser) doesn't run.
    event.preventDefault();
    leave();
  }, [leave]);
  const handleAddressKey = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    edit();
  }, [edit]);
  const back = useCallback(() => bridge.back(tab.id), [bridge, tab.id]);
  const forward = useCallback(() => bridge.forward(tab.id), [bridge, tab.id]);
  const reload = useCallback(() => {
    trackWebPreviewAction("reload", "address_bar");
    bridge.reload(tab.id);
  }, [bridge, tab.id]);
  const openInBrowser = useCallback(() => {
    if (!addressUrl) return;
    trackWebPreviewAction("open_in_browser", "address_bar");
    openObject({ kind: "page", url: addressUrl }, { from: "page", openerTab: openerTabOf(tab.id), pageAction: "openInBrowser" });
  }, [addressUrl, tab.id]);
  const backLabel = formatMessage({ id: "webPreview.back" });
  const forwardLabel = formatMessage({ id: "webPreview.forward" });
  const refreshLabel = formatMessage({ id: "webPreview.refresh" });
  const openLabel = formatMessage({ id: "webPreview.openInBrowser" });
  const addressLabel = formatMessage({ id: "webPreview.address" });
  return (
    <PaneRow
      className="@container/address flex items-center gap-1 px-(--column-margin)"
      data-testid="web-preview-address-bar"
    >
      <Tooltip content={backLabel}>
        <PanelAction aria-label={backLabel} onClick={back} disabled={!tab.canGoBack} data-testid="web-preview-history-back">
          <ArrowLeft />
        </PanelAction>
      </Tooltip>
      <Tooltip content={forwardLabel}>
        <PanelAction aria-label={forwardLabel} onClick={forward} disabled={!tab.canGoForward} data-testid="web-preview-history-forward">
          <ArrowRight />
        </PanelAction>
      </Tooltip>
      <Tooltip content={refreshLabel}>
        <PanelAction aria-label={refreshLabel} onClick={reload} disabled={empty} data-testid="web-preview-refresh">
          <RefreshCw />
        </PanelAction>
      </Tooltip>
      <form className="mx-1 flex min-w-0 flex-1" onSubmit={submit} noValidate>
        <InputGroup size="md" className="min-w-0 flex-1">
          {field ? (
            <InputGroupInput
              ref={inputRef}
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label={addressLabel}
              data-invalid={invalid || undefined}
              placeholder={formatMessage({ id: "webPreview.addressPlaceholder" })}
              value={text}
              onChange={type}
              onKeyDown={handleFieldKey}
              onBlur={leave}
              data-testid="web-preview-address-input"
            />
          ) : (
            <>
              {tab.site ? (
                <InputGroupAddon align="inline-start">
                  <BrowserSiteSettings bridge={bridge} tab={tab} />
                </InputGroupAddon>
              ) : null}
              {insecure ? (
                <Badge appearance="soft" variant="warning" className={`${tab.site ? "" : "ml-2"} shrink-0 self-center`} data-testid="web-preview-not-secure">
                  {formatMessage({ id: "webPreview.notSecure" })}
                </Badge>
              ) : null}
              {/* The address as text, its host alone and bold (raft-ui has no read-only address field); pressing it makes it the field. After the site settings addon or the Not secure badge it starts 8px on, the gap a start addon leaves before an input. */}
              <div
                role="button"
                tabIndex={0}
                aria-label={addressLabel}
                title={addressUrl ?? undefined}
                onClick={edit}
                onKeyDown={handleAddressKey}
                className={`min-w-0 flex-1 cursor-text pr-3 ${insecure ? "pl-2" : tab.site ? "pl-0" : "pl-3"} font-sans text-callout outline-none keyboard:focus-visible:shadow-focus`}
                data-testid="web-preview-address"
              >
                <span data-testid="web-preview-host"><SiteDomain host={host} className="font-bold text-foreground" /></span>
              </div>
            </>
          )}
          {/* What acts on this address lives in the field, at its trailing edge (the address never runs under it). */}
          {appPage ? null : (
            <InputGroupAddon align="inline-end">
              <Tooltip content={openLabel}>
                <Button type="button" size="icon-md" variant="ghost" aria-label={openLabel} onClick={openInBrowser} disabled={empty} data-testid="web-preview-open-tab">
                  <ArrowUpRight />
                </Button>
              </Tooltip>
            </InputGroupAddon>
          )}
        </InputGroup>
      </form>
      <SignedInWithRaftNotice tabId={tab.id} />
      {trailing}
    </PaneRow>
  );
}
