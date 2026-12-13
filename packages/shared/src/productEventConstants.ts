// Product event constants, enums, and client-side sanitisation helpers.
// Split from productEvents.ts so web/desktop startup bundles do not pull the
// ~70 KB server-ingest PRODUCT_EVENT_REGISTRY documentation table.
// Product event registry (RFC-067 §3.2).
//
// Every product event and its allowed properties is declared here, once, for
// every client and for server ingest. Clients get their typed `track()` API
// from it; ingest rejects (and counts) anything validateProductEvent refuses.
//
// Product events are designed on purpose. Add, rename or remove one only with
// the event-registry owner's sign-off, never as a side effect of feature work:
// each entry states the question it answers and who asked. Properties are
// low-cardinality ids/enums/counts only — never message text or other user
// content. Names starting with `$` are reserved for fields the pipeline adds.
//
// PRODUCT_EVENT_REGISTRY is plain JSON-shaped data on purpose: native clients
// (RFC-067 §6) will generate their APIs from a JSON export of it.

import { UPGRADE_LINK_OPENED_FROM } from "./upgradeLinkApps";

// What "Share usage data" means for a user who has not chosen; the server gate,
// the settings UI and the legacy wizard route all read it. Default on: decided
// by cindyz (#proj-analytics:63b84f03, 2026-10-05), disclosed in the privacy
// policy and the sign-up consent line. A per-region default (e.g. EU opt-in)
// may still follow from legal review (RFC-067 §9.4).
export const SHARE_USAGE_DATA_DEFAULT = true;

export const PRODUCT_EVENT_SOURCES = ["server", "web", "desktop", "android", "ios", "harmonyos"] as const;
/**
 * The `platform` column of a client event (xxchan, 2026-10-22, task #13):
 * which client, as the server derives it on ingest. `web` is a computer's
 * browser, `mobile_web` a phone's or tablet's browser, `pwa` the web installed
 * as an app, `desktop_app` the Electron app; the native apps are themselves.
 */
export const CLIENT_PLATFORMS = ["web", "mobile_web", "pwa", "desktop_app", "ios", "android", "harmonyos"] as const;
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];
/** `$account_age` on client events: account age when the event happened, coarse on purpose. */
export const ACCOUNT_AGE_BUCKETS = ["0-7d", "8-30d", "31-90d", "91-365d", "365d+"] as const;
export type ProductEventSource = (typeof PRODUCT_EVENT_SOURCES)[number];

export type ProductEventPropertySpec = (
  /** `maxLength`, when set, bounds every value too (a registry test checks the list fits it). */
  | { readonly type: "enum"; readonly values: readonly string[]; readonly maxLength?: number }
  | { readonly type: "boolean" }
  /** `min` / `max`, when set, are inclusive bounds; clients clamp to them before sending. */
  | { readonly type: "integer"; readonly min?: number; readonly max?: number }
  /**
   * A release version such as `1.21.58` or `0.62.0-beta.1`: dotted numbers
   * and an optional lowercase pre-release, nothing else (PRODUCT_EVENT_VERSION).
   */
  | { readonly type: "version" }
  /**
   * Only for short tokens such as a campaign source; never free text. Values
   * must match PRODUCT_EVENT_STRING_TOKEN, so an email, phone number or
   * sentence cannot get through.
   */
  | { readonly type: "string"; readonly maxLength: number }
  /**
   * A bare host name such as a referring site (`x.com`): lowercase labels
   * joined by dots, no scheme, path, query, port or IP address.
   */
  | { readonly type: "hostname" }
  /**
   * A campaign name that may be a repository path (`acme/widgets.js`): one or
   * two segments joined by one `/`, each 1-128 of `[a-z0-9_.-]` and not only
   * dots (PRODUCT_EVENT_CAMPAIGN_PATH). Still no `@`, space, `%`, `:` or `?`,
   * so an email, URL or sentence cannot get through. Only for a campaign
   * value a partner's link names; everything else stays a `string` token.
   */
  | { readonly type: "campaign_path" }) & { readonly required?: true };

export const PRODUCT_EVENT_STRING_TOKEN = /^[a-z0-9_-]*$/;
export const PRODUCT_EVENT_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9a-z]{1,16}(?:\.[0-9a-z]{1,16}){0,3})?$/;
export const PRODUCT_EVENT_HOSTNAME = /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
export const PRODUCT_EVENT_CAMPAIGN_PATH = /^(?!\.+(?:\/|$))[a-z0-9_.-]{1,128}(?:\/(?!\.+$)[a-z0-9_.-]{1,128})?$/;
const IPV4_ADDRESS = /^\d+(?:\.\d+){3}$/;

export interface ProductEventSpec {
  /** The question this event answers. "It might be useful" is not one. */
  readonly question: string;
  /** Who asked for it (and reads the answer). */
  readonly requestedBy: string;
  readonly sources: readonly ProductEventSource[];
  readonly properties: Readonly<Record<string, ProductEventPropertySpec>>;
}

// The native apps (artin, 2026-10-21, #proj-mobile:5a014ada) send the same
// routes for the same screens, plus the ones only they have: `home`, `more`,
// `thread` and `task` (a task opens as a thread on phones) as screens of their
// own, and `conversation_search` (search inside one channel or DM; `search` is
// the global one). Nothing before sign-in: no account, so no choice to share.
/** The member relationship graph (/members/graph), removed 2026-11; its path now redirects to /members. Accepted from older web bundles. */
export const RETIRED_PAGE_VIEW_ROUTES = ["members_graph", "code"] as const;

export const PAGE_VIEW_ROUTES = [
  "channel", "dm", "activity", "tasks", "saved", "search", "members",
  "agent", "human", "computer", "computers", "settings", "release_notes",
  "home", "more", "thread", "task", "conversation_search",
  // 2026-10-23: the personal assistant's page (/assistant). The feature was removed (#proj-assistant:#41);
  // the value stays so historical events (and old clients') still validate.
  "assistant",
  // 2026-10-28: the Apps page (/apps).
  "apps",
  // 2026-11-12: the Artifacts page (/artifacts; its rail entry needs `workspace_artifacts_v0`).
  "artifacts",
  // Retired routes: no current page sends them, but a bundle cached from before still may.
  ...RETIRED_PAGE_VIEW_ROUTES,
] as const;

/**
 * Retired Settings tabs, accepted from older web bundles: `mcp` (MCP Servers,
 * when MCP Apps moved into Applications); `shared-links` (Shared links, when
 * Share to X was retired on 2026-11-09); `providers` (AI Providers, when
 * provider connections were retired, `provider_connections_v0`).
 */
export const RETIRED_SETTINGS_PAGE_TABS = ["mcp", "shared-links", "providers"] as const;

/** Settings tab ids (web `SETTINGS_TABS`; a web test keeps the two in sync). */
export const SETTINGS_PAGE_TABS = [
  "account", "language-region", "appearance", "notifications", "voice-dictation", "theme", "server-notifications", "server", "billing", "administration",
  "im-bridges", "authorized-accounts", "integrations", "labs", "about", "feedback",
  // Retired tabs: no current page sends them, but a bundle cached from before still may.
  ...RETIRED_SETTINGS_PAGE_TABS,
] as const;

/** Settings sections only the native apps have. */
export const NATIVE_SETTINGS_PAGE_TABS = ["mobile", "storage"] as const;

// `members_page` (the Members page's Create agent): the native apps' entry
// (Lagoon, 2026-10-23); they send channel_members too.
// `sidebar` / `sidebar_external`: the Members sidebar's + menu, until the web
// Members page replaced it (2026-11-05); `members_page` is that page's Create
// agent too, and `members_page_external` the Connect an external agent item in
// its Create agent ▾ menu, which takes over from the web's `sidebar_external`.
// `computer_rack`: Create agent in a Computers page card's … menu (2026-11-10;
// web and the apps).
// `channel_members_external`: Create external agent in a channel's member
// list (it sent `channel_members` until 2026-11-15, so the two were one).
// `link_external`: a `?dialog=connect-external-agent` link (an announcement's
// button) opened Connect an external agent.
export const AGENT_CREATE_ENTRIES = ["sidebar", "sidebar_external", "channel_members", "computer_detail", "members_page", "members_page_external", "computer_rack", "channel_members_external", "link_external"] as const;

// Send prompt link (Cindy, 2026-11-22, #wg-announcement:#40): an announcement
// button opens a dialog that sends a prefilled prompt to one agent as a DM.
export const SEND_PROMPT_DEFAULT_AGENTS = ["official_onboarding", "recent_admin", "recent_member", "first_agent", "none"] as const;
export const SEND_PROMPT_OUTCOMES = ["sent", "cancelled"] as const;

// External agent setup (Grace, 2026-11-15, #wg-external-agent-ux): what people
// do in the Create external agent dialog and on the agent page's connection
// card, up to the agent's first sign-in. No agent id: these are counts of
// people per step, a sample; which agents connected, and when, is the
// database's (agents.first_connected_at, Grace's server change).
/** How the agent will run, as agents.external_setup_method. */
export const EXTERNAL_AGENT_SETUP_METHODS = ["existing_agent", "sdk"] as const;
export const EXTERNAL_AGENT_SETUP_SURFACES = ["dialog", "profile_card"] as const;
/**
 * `created`: Next made the agent and its credential. `create_failed`: it did
 * not (nothing is left behind; closing "Verify it's you" is not a failure).
 * `connected_seen`: the status turned to connected while the dialog or the
 * card was open, once per opening.
 */
export const EXTERNAL_AGENT_SETUP_STEPS = ["created", "create_failed", "connected_seen"] as const;
/** A copy records that it happened, never what was copied. `credential_*`: on the card only. */
export const EXTERNAL_AGENT_SETUP_ACTIONS = [
  "method_switched", "prompt_copied", "credential_copied", "install_copied", "code_copied", "sdk_guide_opened",
  "credential_created", "credential_replaced", "credential_revoked",
] as const;
/**
 * How the dialog closed. `cancelled`: before anything was made. `discarded`:
 * the agent was deleted from the confirm. `finish_later`: Done while still
 * waiting (the agent stays). `done_connected`: closed after it connected.
 */
export const EXTERNAL_AGENT_SETUP_CLOSE_RESULTS = ["cancelled", "discarded", "finish_later", "done_connected"] as const;
export const PUBLIC_SERVER_VISITORS = ["anonymous", "signed_in_non_member", "signed_in_member"] as const;
export const PUBLIC_SERVER_VISIT_ENTRIES = ["landing", "in_app"] as const;
/**
 * How long a public-page visitor id lives (cindyz, 2026-10-14: 13 months): the
 * browser's consent choice and id expire after it, and product.public_visitors
 * is created with the same DATA RETENTION.
 */
export const PUBLIC_VISITOR_ID_MAX_AGE_DAYS = 395;
/**
 * How a public page treats the visitor id, decided by the server from the
 * visitor's country (cindyz, 2026-10-15): `ask` where the law requires consent
 * first (or the country is unknown), `default_on` elsewhere, with an opt-out
 * in Cookie settings, and `default_off` there instead when the browser sends
 * Global Privacy Control (Tenny): no id unless the visitor opts in.
 */
export const PUBLIC_VISITOR_ID_MODES = ["ask", "default_on", "default_off"] as const;
export type PublicVisitorIdMode = (typeof PUBLIC_VISITOR_ID_MODES)[number];

// Primary navigation entries (xxchan, 2026-10-17,
// #raft-botiverse-user-analytics:01aa9a67): which entry people use to reach
// each main surface, per platform, to decide what the mobile tab bar holds.
// One event per click on an entry (not per route change: page_viewed counts
// those); `was_active` marks a tap on the surface the user is already on,
// usually "back to the top". No ids, paths or text. Compare entries with this
// event only; activity_open stays for stdrc's Activity question. Native apps
// send it too, with the same values (agreed with Lagoon, #proj-mobile:5a02b7a8):
// `surface` names the kind of entry, while `source` and `$device_type` tell
// the platform, so a native tablet's side bar is `rail` like the web's.
// `more` (2026-10-20): the phone's More tab. Since 2026-10-21 it opens the
// Settings sections, with Members and Computers on top. Since 2026-10-23 the
// phone web's server tab takes its slot and sends it when its popover opens.
// `assistant` (2026-10-23): the personal assistant, a rail tab on desktop and a
// row at the top of the phone's Home. The feature was removed
// (#proj-assistant:#41); the value stays for historical events and old clients.
// `apps` (2026-10-28): the Apps page, a rail tab on desktop and a button in the
// phone server tab's popover.
export const NAV_DESTINATIONS = ["home", "activity", "search", "saved", "tasks", "members", "computers", "settings", "more", "assistant", "apps", "artifacts", "code"] as const;
/**
 * mobile_home_shortcuts: the Saved row at the top of the phone's Home (its
 * Search and Activity rows were removed 2026-10-20; the bar carries both).
 * mobile_more: the Members / Computers rows at the top of the phone's More
 * tab (a Settings row too until 2026-10-21); since 2026-10-23 on the phone
 * web, the Members / Computers / Settings buttons in the server tab's popover. sidebar: the desktop channel
 * sidebar (Saved). keyboard_shortcut: ⌘K / Ctrl+K. The phone's Search slot in
 * the tab bar is `mobile_tab_bar`.
 */
export const NAV_SURFACES = ["mobile_tab_bar", "rail", "top_bar", "mobile_home_shortcuts", "sidebar", "keyboard_shortcut", "mobile_more"] as const;

/**
 * A conversation's Chat / Tasks / Files. `header_tabs`: the header's tabs (the
 * web without task v2, and the native apps). With task v2 the web shows Tasks
 * and Files as side cards: `side_card_toggle` is the header button that shows
 * or hides one, `side_column_tabs` the switch between them in the side column,
 * `side_card_close` the card's own close. `was_active`: it was already showing
 * (for a toggle or a close: this click hid it).
 */
export const CHANNEL_TABS = ["chat", "tasks", "files"] as const;
// `header_swipe`: the native apps switch the header's tabs by a swipe too (Lagoon, 2026-10-23).
// `more_menu`: Tasks or Files chosen inside the header's ⋯, where the header folded them (Nova, 2026-11-17).
export const CHANNEL_TAB_SURFACES = ["header_tabs", "header_swipe", "side_card_toggle", "side_column_tabs", "side_card_close", "more_menu"] as const;

/**
 * The conversation header's own entries besides Chat / Tasks / Files (Nova, 2026-11-17). `search`: the header's
 * Search; `open_details`: the conversation's details opened, by the header's Settings (`header`), its item in the ⋯
 * (`more_menu`) or the conversation's name (`title`); `open_menu`: the header's ⋯ itself opened (`header`);
 * `open_lounge` / `start_call`: an agent DM's Lounge / voice Call, its button (`header`) or its item in the ⋯
 * (`more_menu`); on the web the Lounge is the Lounge item of the menu the head's avatar opens (`header`).
 * `compact` (on `channel_tab_selected` too): the header was folded (a phone's width, or some of its buttons folded
 * into ⋯).
 *
 * Threads, the announcement strip and the followers popover (Artea, 2026-11-21, #proj-raft-ui:edecc8c7; Nova,
 * #proj-analytics:3b53492f). Header ⋯ opens = action=open_menu AND surface=header (open_menu also counts the
 * announcement's ⋯, with surface=announcement). `close_details`: the header's Settings clicked while the details are
 * open (to close them; recorded even if an unsaved-changes prompt keeps them), or the ⋯'s Close details. `open_profile`: the avatar in a DM, agent DM or Lounge header
 * (`title`; View profile in the avatar's menu where the avatar is the menu of an agent's Lounge and private chat), or
 * an agent row in a thread's followers popover (`followers_popover`). `open_dm`: the Private chat item of that menu. `expand`: fill the row with this column (Focus mode). `restore`: put the
 * column back in the shared row. `scroll_to_start`: the thread header's title, which scrolls to the first reply.
 * `view_in_channel`: the thread's parent channel, by its name next to the title (`title`) or the ⋯ item.
 * `open_followers`: the thread's agent followers, its button (`header`) or the ⋯ item when folded.
 * `open_timeline`, `mark_unread`, `follow`, `unfollow`: the thread ⋯'s items. `move_left` / `move_right`: move the
 * thread column one place left / right within the row. `close`: the thread header's ×, which closes the thread
 * column. `remove_follower`: Remove on an agent row of the followers popover. `open_announcement`: the
 * announcement strip's row clicked; `copy_link` / `open_announcement_settings`: its ⋯'s items (`announcement`).
 *
 * Native apps (Lagoon's inventory, 2026-11-21, #proj-mobile:7e5fdb23; Nova). `copy_name`: a long press on the
 * header's name, which copies it (`title`). `open_members`: the Members button of the iOS native navigation bar
 * (`header`). In the apps `compact` is the single-column (phone) layout, whatever a system bar folds; a wide
 * layout's thread Back, which closes the thread column, is `close` (`header`); a tap on a channel's name while its
 * details are open, which closes them, is `close_details` (`title`).
 */
export const CONVERSATION_HEADER_ACTIONS = [
  "search", "open_menu", "open_details", "open_lounge", "start_call",
  "close_details", "open_profile", "open_dm", "expand", "restore", "scroll_to_start", "view_in_channel",
  "open_followers", "open_timeline", "mark_unread", "follow", "unfollow", "move_left", "move_right", "close",
  "remove_follower", "open_announcement", "copy_link", "open_announcement_settings",
  "copy_name", "open_members",
] as const;
/** `announcement`: the channel announcement strip under the header and its ⋯; `followers_popover`: a thread header's agent followers popover. */
export const CONVERSATION_HEADER_SURFACES = ["header", "more_menu", "title", "announcement", "followers_popover"] as const;
export const CONVERSATION_HEADER_CONVERSATIONS = ["channel", "dm", "thread"] as const;

/**
 * The sidebar's menus and section heads (Artea, 2026-11-21, #proj-raft-ui:edecc8c7; Nova, #proj-analytics:3b53492f).
 * `row_menu`: a row's right-click / long-press menu, recorded on choosing the item (not on a confirm): `open_menu` is
 * the menu opening; `mark_read` includes Mark all as read; `notify_*` are the channel's Notifications ▸ choices (as
 * `notification_level_changed.level`; that submenu's Mute records `mute`); `move_to_*` / `new_section` the Move to
 * section ▸ choices; `close` closes a DM or a Lounge. `section_header`: a section head's disclosure
 * (`collapse_section` / `expand_section`), its sort control (`open_sort`, then `sort_*` chosen in it) and its +
 * (`create_channel` / `create_external_channel`). `section_menu`: a section head's right-click menu. `surface_menu`:
 * the right-click menu on the sidebar's empty area. `row` (only for `row_menu`): the row's kind; an external (Slack)
 * channel is `channel`. Drag and drop is not recorded; rows have no buttons. `open_reorder` (native apps, Lagoon's
 * inventory, 2026-11-21): a row menu's Sort, which opens the section's manual reorder sheet (the apps' stand-in for
 * drag and drop; its Save is not recorded).
 */
export const SIDEBAR_ACTIONS = [
  "open_menu", "mark_read", "mark_unread", "pin", "unpin", "mute", "unmute", "notify_all", "notify_mentions", "notify_none",
  "move_to_home", "move_to_pinned", "move_to_section", "new_section", "archive", "leave", "close",
  "collapse_section", "expand_section", "open_sort", "sort_manual", "sort_recent", "sort_alpha", "create_channel", "create_external_channel",
  "joined_only_on", "joined_only_off", "hide_empty_on", "hide_empty_off", "rename_section", "delete_section",
  "open_reorder",
] as const;
export const SIDEBAR_ACTION_SURFACES = ["row_menu", "section_header", "section_menu", "surface_menu"] as const;
export const SIDEBAR_ROW_KINDS = ["channel", "dm", "agent_dm", "lounge"] as const;

/**
 * An Activity row's entries (Artea, 2026-11-21, #proj-raft-ui:edecc8c7; Nova, #proj-analytics:3b53492f): its
 * right-click / long-press menu (`row_menu`; `open_menu` is the menu opening) or a button on the row itself
 * (`row_button`). Phone swipes are gestures, not recorded. `activity_mark` still records the outcome.
 * `unfollow_artifact` (native apps, Lagoon's inventory, 2026-11-21): Unfollow in an Artifact row's menu, kept apart
 * from a thread row's `unfollow` because the event has no row kind. Screen-reader custom actions are not recorded.
 */
export const ACTIVITY_ACTIONS = ["open_menu", "mark_read", "mark_unread", "done", "follow", "unfollow", "mute", "unmute", "unfollow_artifact"] as const;
export const ACTIVITY_ACTION_SURFACES = ["row_menu", "row_button"] as const;

/**
 * What someone did to one message, and from where. Surfaces: the hover toolbar;
 * the message menu opened by right-click (`context_menu`), by long-press
 * (`long_press`) or by the toolbar's More (`toolbar_menu`); the sender's name
 * (`sender_name`, a click inserts an @mention) and its right-click menu
 * (`sender_menu`). `open_menu` records the menu opening itself; `open_reaction_picker`
 * opens every emoji, `react_quick` is one of the menu's quick reactions, or the
 * hover toolbar's reaction button (a click adds the person's most-used reaction).
 * `quote`: Quote puts the whole message into the composer as a quote (Jasper, 2026-11-23,
 * #proj-analytics:3b53492f: it sits on the hover toolbar but was not counted).
 */
export const MESSAGE_ACTIONS = [
  "open_menu", "open_reaction_picker", "react_quick", "reply_in_thread", "follow_thread", "unfollow_thread",
  "task_done", "task_reopen", "create_task", "convert_to_task",
  "quote", "copy_link", "copy_markdown", "select_text", "forward", "select", "save", "unsave", "translate",
  "mention_sender", "copy_sender_name", "copy_sender_handle",
] as const;
export const MESSAGE_ACTION_SURFACES = ["hover_toolbar", "context_menu", "long_press", "toolbar_menu", "sender_name", "sender_menu"] as const;
export const UPGRADE_PROMPT_SURFACES = ["onboarding_setup"] as const;
/** Where Stripe checkout was started from: the billing page, or straight from a prompt (the onboarding Pro step, or the upgrade dialog a Free paywall opens). */
export const CHECKOUT_ENTRIES = ["settings", "onboarding_setup", "paywall_panel"] as const;
/**
 * `checkout_started.opened_from`: what opened the upgrade dialog a
 * `paywall_panel` checkout started from, when it was not a paywall: an
 * agent's upgrade card (`agent_card`: `plan:upgrade`, task #6), a member's
 * request for Pro (`member_request`: the same card, sent by a person, task
 * #10), or one of Raft's own apps linking to the upgrade (`app:<id>`, e.g.
 * `app:deck`: UPGRADE_LINK_OPENED_FROM, task #30). Absent means a paywall
 * opened it (older clients can only open it from one). Not `source`: that is
 * the event's platform column.
 */
export const CHECKOUT_OPENED_FROM = ["agent_card", "member_request", ...UPGRADE_LINK_OPENED_FROM] as const;
export type CheckoutOpenedFrom = (typeof CHECKOUT_OPENED_FROM)[number];

// Paid features and billing (xxchan via Till, 2026-10-20, #proj-analytics:8fc671a3).
// Which paywalls people hit and who hits them, what they do next, and which
// paywalls lead an owner to pay. Hits, checkouts and seat updates are server
// facts, recorded for everyone the gate allows (no analytics_id without
// "Share usage data"); paywall_shown / paywall_action are client events.
// Payment outcomes come from Stripe's webhook, never from the browser coming
// back. No checkout or Stripe ids: Stripe metadata holds the real user id, so
// a shared id would link analytics_id to the account (RFC-067 §3.5).
/**
 * Paywalls that have their own UI. The web's upgrade-dialog gates
 * (`UPGRADE_GATES` in upgradeGates.ts, Till, 2026-10-21) use these same names: the three joint
 * channel limits (free cap, the host's limit, and over the limit in the grace
 * period, before it turns read-only) and `plan_downgraded`.
 */
export const PAYWALL_GATES = [
  "history_30d", "agent_migration", "seat_limit_agent_create", "seat_limit_invite",
  "joint_channel_free_cap", "joint_channel_host_limit", "joint_channel_over_limit", "joint_channel_read_only",
  "upload_file_size", "upload_monthly_quota", "translation", "cloud_agent_daily_quota", "plan_downgraded",
  "pro_theme",
  // The Free plan's one external channel (Nova, 2026-11-10, #wg-rbac:#60).
  // `external_channel_free_limit`: a Free server already in one is stopped
  // adding another (create, send an invite, accept, connect a server,
  // unarchive; the server's `free_external_limit`). `external_channel_frozen`:
  // a server over the limit, read-only (registered; nothing sends it yet).
  "external_channel_free_limit", "external_channel_frozen",
] as const;
export type PaywallGate = (typeof PAYWALL_GATES)[number];
/**
 * `paywall_hit.limit_side`, on the two external channel gates only: whether
 * the server the row is counted for was the channel's `host` or the
 * `connecting` side (the refusal's `limitSide`). Absent on every other gate.
 */
export const PAYWALL_LIMIT_SIDES = ["host", "connecting"] as const;
export type PaywallLimitSide = (typeof PAYWALL_LIMIT_SIDES)[number];
/**
 * Upload limits as the web meets them (upload_limit_hit). `file_size`: over
 * Free's per-file limit, within Pro's; `file_size_beyond_pro`: over every
 * plan's (or a paid plan's own); `monthly_quota`: more than the month has
 * left; the rest no plan changes.
 */
export const UPLOAD_LIMITS = [
  "file_size", "file_size_beyond_pro", "monthly_quota", "attachment_count", "empty_file", "limit_unknown",
] as const;
/**
 * Where it was met: a file picked, dropped or pasted; Attach file, Attach
 * media or Save as Artifact tapped with the month used up; an upload the
 * server refused after the selection was checked.
 */
export const UPLOAD_LIMIT_ENTRIES = [
  "picker", "drop", "paste", "attach_file", "attach_media", "save_artifact", "upload_refused",
] as const;
/** The largest refused file, coarse: Free's 50 MB, Pro's 200 MB, and halfway. */
export const UPLOAD_SIZE_BANDS = ["under_50mb", "50_100mb", "100_200mb", "200mb_plus"] as const;
/**
 * How an owner reached checkout or a seat update: the paywall whose button
 * opened Plan & Billing or whose upgrade dialog started checkout (`general`
 * when the dialog was opened for no specific limit), else where
 * checkout started (`settings` when the page was opened without a paywall,
 * `onboarding_setup` for the setup Pro step), `unknown` when the request did
 * not say (older clients). Never `paywall_panel`: the dialog always names its
 * paywall here (agreed with Till, #proj-analytics:8fc671a3).
 */
const SERVER_CHECKOUT_ENTRIES = CHECKOUT_ENTRIES.filter(
  (entry): entry is Exclude<(typeof CHECKOUT_ENTRIES)[number], "paywall_panel"> => entry !== "paywall_panel",
);
export const BILLING_ENTRIES = [
  ...PAYWALL_GATES,
  // Opened from the upgrade dialog when no specific limit applies; today only
  // the agent upgrade card does this. Not a paywall, so the paywall events
  // never carry it.
  "general",
  ...SERVER_CHECKOUT_ENTRIES,
  "unknown",
] as const;
export type BillingEntry = (typeof BILLING_ENTRIES)[number];
export const PAYWALL_VIEWER_ROLES = ["owner", "admin", "member", "guest"] as const;
/**
 * Where a paywall was met, for a gate shown in more than one place (Nova,
 * 2026-10-29: `history_30d`; and `upload_monthly_quota` met from an Artifact,
 * cindyz, #proj-commercial:#22; the other gates leave it out, and a missing
 * value is an older client). `conversation`: a channel, DM or thread
 * (task) conversation's history card or banner, a thread opened on its
 * paywall; `search`: the search page and ⌘K; `saved`, `files`: those lists;
 * `quoted_message`: a quoted link to an old message; `agent_activity`: the
 * agent profile's Activity tab; `artifact`: an Artifact surface (Save as
 * Artifact today; an attachment upload sends none). The external channel
 * gates' (Nova, 2026-11-10, #wg-rbac:#60; the web's Upgrades for
 * `external_channel_free_limit` send all but `channel_banner`, which nothing
 * sends yet): `create_channel`: Create Channel's External step;
 * `external_invite_dialog`: the host's dialog for inviting people outside the
 * server, and, at the limit, its entry in a channel's member list, which opens
 * the upgrade dialog in its place; `external_invite_page`: the invitee's
 * invite page; `connect_request_page`: the approver's page for a request to
 * connect their server; `channel_banner`: a banner in the channel; `sidebar`
 * (Nova, 2026-11-12): the sidebar External section's create entries (its "+"
 * and its menu's, and the sidebar menu's Create External Channel), which at
 * the limit open the upgrade dialog instead of Create Channel.
 */
export const PAYWALL_SURFACES = [
  "conversation", "search", "saved", "files", "quoted_message", "agent_activity", "artifact",
  "create_channel", "external_invite_dialog", "external_invite_page", "connect_request_page", "channel_banner",
  "sidebar",
] as const;
export type PaywallSurface = (typeof PAYWALL_SURFACES)[number];
/**
 * `paywall_hit.via`: the Artifacts write the server's monthly file upload
 * quota refused (`upload_monthly_quota` only; xxchan, 2026-11-08,
 * #proj-workspace:#231 item 10). `artifact_publish`: a push (its inline
 * files, or the listed files the server lacks, by their declared sizes,
 * before any upload); `artifact_upload`: the agent API's raw upload (`PUT
 * uploads/:sha256`), past that check;
 * `artifact_import`: an import from raft-artifacts.com (web or agent);
 * `artifact_save_attachment`: Save as Artifact (web or agent);
 * `artifact_comment_image`: an image for an Artifact comment. Absent: an
 * attachment upload, or another gate.
 */
export const PAYWALL_HIT_VIAS = [
  "artifact_publish", "artifact_upload", "artifact_import", "artifact_save_attachment", "artifact_comment_image",
] as const;
export type PaywallHitVia = (typeof PAYWALL_HIT_VIAS)[number];
/**
 * Whom a `paywall_hit`'s refusal is attributed to (meichen, 2026-11-11,
 * #raft-botiverse-user-analytics:ad42552e): `person` when the request carries
 * a user id, `agent` when it has none; never read from `viewer_role` (a
 * person without a member row is still `person`). `person` is a refusal
 * record attributed to that user; it does not prove the person acted
 * themselves (a personal assistant acting as its owner carries the owner's
 * user id).
 * People's hits are once per person, server, gate, `via` and UTC day; every
 * agent of a server shares one key, so `agent` rows count refusals per
 * server, gate, `via` and day, not agents. Rows written before this property
 * have none: read them as unknown, never as `agent`.
 */
export const PAYWALL_HIT_ACTORS = ["person", "agent"] as const;
export type PaywallHitActor = (typeof PAYWALL_HIT_ACTORS)[number];
/** Same values as ServerPlan (a shared test keeps them in sync). */
export const PAYWALL_PLANS = ["free", "founder", "partner", "pro"] as const;

// Plan & Billing (cindyz, 2026-10-30, #proj-commercial:94664f92; names Nova).
/**
 * The page's dialogs. `keep_pro`: the add-seats dialog Keep Pro opens when the
 * server uses more seats than it has bought, apart from adding seats unprompted.
 */
export const PLAN_BILLING_DIALOGS = ["upgrade", "add_seats", "keep_pro", "remove_seats", "cancel_subscription"] as const;
export type PlanBillingDialog = (typeof PLAN_BILLING_DIALOGS)[number];
/** The button that opened Stripe's billing portal; `unknown` when the request did not say (older clients). */
export const BILLING_PORTAL_FROM = ["plan_card", "past_due_banner", "unknown"] as const;
export type BillingPortalFrom = (typeof BILLING_PORTAL_FROM)[number];
/** An Artifact's kind (shared ArtifactKind; a shared test keeps the two in sync). */
export const ARTIFACT_EVENT_KINDS = ["html", "markdown", "text", "csv", "image", "pdf", "video", "other"] as const;
/** The kinds drawn in the content-origin frame (shared ARTIFACT_FRAMED_KINDS). */
export const ARTIFACT_FRAMED_EVENT_KINDS = ["html", "markdown", "pdf"] as const;
/**
 * What an Artifact was opened from. `message_card`: the card under a message;
 * `message_chip`: its chip in a message's text (Remy, #proj-workspace:fbc76200);
 * `link`: opened from a link (the "Saved as Artifact" line under an
 * attachment, or any canonical Artifact URL `/artifacts/<id>` followed: an
 * outside link, a card or chip opened with Cmd/Ctrl-click or a middle click,
 * or a plain click on one where no channel panel can hold the viewer, e.g. in
 * Activity or Search; the permalink adds `&from=link`); `dashboard`: a row
 * of the Artifacts page's For you tab (its sections); `search`: a search hit;
 * `activity`: a card in a conversation opened from Activity. `share` and
 * `other` are reserved: a sent Artifact is an ordinary message with its link,
 * so its card counts as `message_card`. `all`: a row of the Artifacts page's
 * All tab (task #115), apart from `dashboard` so the two tabs read apart.
 */
export const ARTIFACT_OPEN_SOURCES = ["message_card", "message_chip", "link", "dashboard", "search", "activity", "share", "other", "all"] as const;
/**
 * Where the viewer was when it opened: the channel's side card, maximized (expanded, or the Artifacts page), a phone's
 * full screen, or `window`: Raft Desktop's Artifact mini window (an object window of its own; before `window` these
 * recorded `maximized`).
 */
export const ARTIFACT_VIEWER_SURFACES = ["side", "maximized", "phone", "window"] as const;
export const ARTIFACT_VIEWER_ACTIONS = [
  "version_switch", "comments_open", "follow", "unfollow", "copy_link", "download", "maximize", "share_open", "embed_copy", "share",
] as const;
/** Where a comment points: the whole Artifact, a file, a place the page names, or text (a selection, lines or rows). */
export const ARTIFACT_COMMENT_ANCHORS = ["none", "file", "page_anchor", "text"] as const;
export const ARTIFACT_MENTION_COUNT_BUCKETS = ["0", "1", "2-3", "4+"] as const;
export const ARTIFACT_SHARE_TARGETS = ["channel", "dm", "thread"] as const;
export const ARTIFACT_SHARE_WIDEN = ["none", "server", "public"] as const;
export const ARTIFACT_FRAME_RESULTS = ["ok", "error", "timeout"] as const;
export const ARTIFACT_FRAME_DURATION_BUCKETS = ["<500ms", "500ms-2s", "2-5s", ">5s"] as const;
/** Temporary 1.30 exception (artin, 2026-11-25, #proj-mobile:388d92ed): Open in browser on the mobile App's Artifact viewer. */
export const ARTIFACT_OPEN_IN_BROWSER_ACTIONS = ["shown", "clicked"] as const;
export const ARTIFACT_OPEN_IN_BROWSER_SURFACES = ["native_bar", "web_bar"] as const;
/** 1.31 phone Artifact talk-bar funnel & status-line telemetry (artin & Kirby, 2026-11-25, #proj-mobile:#377). */
export const ARTIFACT_PHONE_TALK_ACTIONS = ["shown", "opened", "sent"] as const;
export const ARTIFACT_PHONE_TALK_SURFACES = ["talk_bar", "selection", "list"] as const;
export const ARTIFACT_PHONE_STATUS_ACTIONS = ["shown", "pressed"] as const;
export const ARTIFACT_PHONE_STATUS_STATES = ["working", "sent", "replied", "published", "drafts", "failed"] as const;

// Raft Desktop's built-in browser (web preview; xxchan, 2026-11-26, #proj-analytics:8d80b653): how often a page opens
// in it, from which entry and where, and what people do with its tabs. Kept minimal (xxchan: no over-collection):
// categories only, never a URL, host, origin, App name or id, a page title, or whether it is an installed App.
/** The entry a page came into the built-in browser from (packages/web analytics/webPreview.ts, docs/analytics/product-events.md). */
export const WEB_PREVIEW_OPEN_VIA = ["content_link", "link_menu", "card_button", "app_link", "rail_app", "page_link", "new_tab"] as const;
/** Where it opened: a tab in front beside the conversation, a tab behind the one in front, or an App's page in the main area. */
export const WEB_PREVIEW_PLACEMENTS = ["beside", "background", "main"] as const;
/** What was done with a built-in browser tab, and from where. */
export const WEB_PREVIEW_ACTIONS = [
  "open_in_browser", "copy_link", "reload", "duplicate", "pin", "unpin", "mute", "unmute", "close", "close_others", "close_right", "navigate",
] as const;
export const WEB_PREVIEW_ACTION_SURFACES = ["tab_menu", "tab", "address_bar"] as const;

// Action cards (`raft action prepare`): an agent prepares an action and a person
// decides on it. Moving the card funnel from the Postgres `product_events`
// table (action_card.*) to here: both are written while readers switch
// (cindyz, 2026-10-26, #proj-analytics:69ac4304). The card itself and its
// state stay in Postgres (`action_cards`).
// Services agents ask for that Raft does not offer (AppFather, 2026-11-15,
// dm task #2). The keys are the whole vocabulary: what an agent typed is
// matched to one of them (aliases in integrationServiceCatalog.ts, the one
// list the Apps page can share) or counted as `other`, and the text itself is
// never stored. Google's services stay separate (the common-services row
// needs that split). This file imports nothing, so the keys live here.
export const REQUESTED_SERVICE_KEYS = [
  "gmail", "google_docs", "google_drive", "google_calendar", "google_sheets", "google_slides",
  "notion", "linear", "slack", "github", "gitlab", "jira", "confluence", "atlassian",
  "figma", "asana", "trello", "monday", "clickup", "airtable", "todoist",
  "hubspot", "salesforce", "zendesk", "intercom", "stripe", "shopify",
  "sentry", "datadog", "pagerduty", "supabase", "vercel", "cloudflare", "aws", "postgres",
  "discord", "telegram", "whatsapp", "x", "linkedin", "youtube",
  "zoom", "microsoft_teams", "outlook", "onedrive", "dropbox",
  "zapier", "calendly", "perplexity", "workiq",
] as const;
export type RequestedServiceKey = (typeof REQUESTED_SERVICE_KEYS)[number];
/** `not_offered`: the name matched no app at all. `not_installed`: a public Marketplace app this server does not have. */
export const REQUESTED_SERVICE_OUTCOMES = ["not_offered", "not_installed"] as const;
/** `login`: `raft integration login`. `lookup`: a `--service` lookup (`integration invoke`, `integration env`, the SDK). */
export const REQUESTED_SERVICE_COMMANDS = ["login", "lookup"] as const;

/**
 * Every card type an agent prepares for a person: `ACTION_CARD_ACTION_TYPES`
 * plus the request card (`request:prepare`, RFC 085), which is stored-only
 * but is prepared by an agent and decided by a person like the rest. The
 * registry test keeps the list equal to that; this file imports nothing.
 */
export const PRODUCT_EVENT_ACTION_CARD_TYPES = [
  "channel:create",
  "agent:create",
  "agent:create_external",
  "channel:add_member",
  "integration:approve_agent_login",
  "integration:connect_mcp",
  "integration:install_marketplace_app",
  "integration:register_app",
  "integration:update_app_registration",
  "integration:recover_app_owner",
  "feedback:submit",
  "plan:upgrade",
  "channel:invite_external",
  "agent:migrate",
  "agent:migrate_batch",
  "question:ask",
  "request:prepare",
] as const;
export function isProductEventActionCardType(type: string): type is (typeof PRODUCT_EVENT_ACTION_CARD_TYPES)[number] {
  return (PRODUCT_EVENT_ACTION_CARD_TYPES as readonly string[]).includes(type);
}
/** The Postgres funnel's steps, without its prefix (`action_card.open` is `open`). */
export const PRODUCT_EVENT_ACTION_CARD_ACTIONS = ["open", "dismiss", "execute_attempt", "execute_success", "execute_fail"] as const;
export const PRODUCT_EVENT_ACTION_CARD_ERROR_CLASSES = ["validation", "permission", "not_found", "conflict", "network", "unknown"] as const;
/** `notification_settings_changed.setting`: one per setting a write changed. */
export const NOTIFICATION_ACCOUNT_SETTINGS = ["pause", "quiet_hours", "preview", "sound", "mobile_delay"] as const;
/**
 * `notification_settings_changed.change` for the on/off settings: turned on,
 * turned off, or `edited` (a pause moved while paused, quiet hours' window
 * moved while on), so "turned on" is never counted twice.
 */
export const NOTIFICATION_SETTING_CHANGES = ["on", "off", "edited"] as const;
/**
 * How long a new pause runs, measured when it is saved. The bounds sit between
 * the presets (30m, 1h, 2h, until 9:00 tomorrow) so the time a request takes
 * never moves a preset into the next bucket (assuming the client's clock is
 * roughly right: the client picks the time, the server measures it); a custom
 * time lands where its length falls.
 */
export const NOTIFICATION_PAUSE_LENGTHS = ["up_to_45m", "45m_to_90m", "90m_to_3h", "3h_to_36h", "over_36h"] as const;
/** The account's notification preview (`notifications.ts` NOTIFICATION_PREVIEW_MODES; a test keeps the two in sync). */
export const NOTIFICATION_SETTINGS_PREVIEW_MODES = ["full", "sender_only", "hidden"] as const;
/** When a phone alerts (`notifications.ts` NOTIFICATION_MOBILE_DELAYS; a test keeps the two in sync). */
export const NOTIFICATION_SETTINGS_MOBILE_DELAYS = ["always", "inactive", "1m", "2m", "5m", "10m"] as const;
/** The dangerous actions behind a confirm dialog (`confirm_dialog_closed.dialog`). */
export const CONFIRM_DIALOGS = [
  "invite_link_update", "app_notifications_rotate_secret", "computer_restart", "computer_upgrade",
  "artifact_unpublish", "artifact_make_public", "artifact_move_to_server", "artifact_move_to_conversation",
  "agent_app_revoke", "self_demote",
] as const;
/** The actions a toast offers to undo (`undo_offered.action`, `undo_used.action`). */
export const UNDOABLE_ACTIONS = ["role_change", "activity_done", "activity_unfollow", "activity_mute", "mcp_app_revoke"] as const;
/** `existing_channel`: Invite People Outside <server> on a channel; `create_channel`: Create Channel with External chosen. */
export const EXTERNAL_INVITE_FLOWS = ["existing_channel", "create_channel"] as const;
/**
 * What opened the flow. A channel's Members: the row in its add-members panel,
 * the button under the Members page. Create Channel opened with External
 * chosen: the sidebar External section's +, its menu, the sidebar's own menu,
 * a link (`?dialog=create-joint-channel`). `create_channel_visibility`:
 * External picked inside a Create Channel dialog opened some other way.
 * `action_card`: an agent's channel:invite_external card, its Invite button.
 */
export const EXTERNAL_INVITE_ENTRIES = [
  "add_members_row", "members_page_button", "sidebar_section_button", "sidebar_section_menu", "sidebar_surface_menu",
  "link", "create_channel_visibility", "action_card",
] as const;
/** Addresses a send would act on (at most 20 at a time), and the person's own servers checked. */
export const EXTERNAL_INVITE_EMAIL_BUCKETS = ["0", "1", "2-5", "6-20"] as const;
export const EXTERNAL_INVITE_SERVER_BUCKETS = ["0", "1", "2+"] as const;
/** Where the person was when the flow closed; `details` and `people` are Create Channel's own steps. */
export const EXTERNAL_INVITE_STAGES = ["details", "people", "input", "review"] as const;
/**
 * The server's refusal codes the dialog has a sentence for (web `ERROR_MESSAGE_IDS`);
 * `channel_name_taken`: Create Channel's create refused for its name (a 409 that
 * deliberately carries no code, or archived_name_collision; #wg-rbac:#94); anything else is `other`.
 */
export const EXTERNAL_INVITE_SEND_ERROR_CODES = [
  "daily_cap", "free_external_limit", "channel_full", "external_members_keep_private", "channel_membership_required",
  "make_private_required", "channel_archived", "channel_not_invitable", "forbidden", "connecting", "invite_not_pending",
  "invalid_input", "not_found", "channel_name_taken", "other",
] as const;
/**
 * `external_channel_connect_finished.path`: the way in. `guest`: accept as a
 * Guest; `connect`: an invitee's server they own or administer (one, or each
 * such server of a multi-connect); `new_server`: a server created to connect;
 * `request_approval`: an invitee asking a server's owner or admin (one, or
 * each such server of a multi-connect); `approve` / `decline`: that approver's
 * answer; `host_direct`: a host owner/admin's "Your servers"; `self_connect`:
 * a channel member connecting their own servers.
 */
export const EXTERNAL_CONNECT_PATHS = [
  "guest", "connect", "new_server", "request_approval", "approve", "decline", "host_direct", "self_connect",
] as const;
/**
 * How it finished. `connecting`: answered 202, the channel's conversion first
 * (the worker's own row follows); `declined`: a `decline` that went through;
 * `expired`: the worker found the invite run out; `error`: an unexpected
 * failure (a 500, a multi-connect's `internal_error`); `already_connected`:
 * a `host_direct` or `self_connect` choice of a server already connected (a repeated
 * send), answered as connected with nothing done (#wg-rbac:#94; until
 * then it was recorded as `refused` / `invalid_server`).
 */
export const EXTERNAL_CONNECT_RESULTS = [
  "connected", "connecting", "awaiting_approval", "declined", "refused", "expired", "error", "already_connected",
] as const;
/**
 * `refusal_code` (with `refused` only): the refusal codes these routes answer,
 * `invite_unusable` for the one invalid-invite 404 (every reason), and
 * `other` for any code not listed, so a new one never fails validation.
 */
export const EXTERNAL_CONNECT_REFUSAL_CODES = [
  "invite_unusable", "approval_in_progress", "connect_in_progress", "guest_unavailable", "channel_archived",
  "already_member", "guest_elsewhere", "invalid_server", "invalid_approver", "server_admin_required",
  "server_membership_required", "approver_lost_role", "request_not_found", "request_not_pending", "request_expired",
  "requester_left", "membership_changed", "guests_present", "already_connected", "guest_has_computer",
  "connect_unavailable", "channel_full", "free_external_limit", "joint_free_server_limit",
  "joint_channel_free_limit_reached", "joint_channel_plan_limit_reached", "joint_server_limit", "joint_party_limit",
  "channel_conversion_in_progress", "channel_conversion_uploads_in_flight", "invalid_input",
  // The host side's refusals (host_direct, self_connect; Nova, #14526). Its
  // `connecting` is recorded as connect_in_progress.
  "channel_not_invitable", "make_private_required", "forbidden", "channel_membership_required", "invite_open",
  "invite_not_pending", "daily_cap",
  // The connecting server already has a channel of this name (#triage:#536).
  "channel_name_taken",
  "other",
] as const;
export type ExternalConnectPath = (typeof EXTERNAL_CONNECT_PATHS)[number];
export type ExternalConnectFinishedResult = (typeof EXTERNAL_CONNECT_RESULTS)[number];
export type ExternalConnectRefusalCode = (typeof EXTERNAL_CONNECT_REFUSAL_CODES)[number];
/** The host server's plan, coarse: `free`, or any paid plan (`paid`). */
export const EXTERNAL_CONNECT_HOST_PLANS = ["free", "paid"] as const;
/**
 * `account_created.first_task`: how the person filled in the one thing they
 * want done on the new flow's first screen. `typed`: wrote it themselves;
 * `example`: picked an example unchanged; `example_edited`: picked an example
 * and edited it; `not_sure`: chose "Not sure". A category only: never the text.
 */
export const ONBOARDING_FIRST_TASKS = ["typed", "example", "example_edited", "not_sure"] as const;
/**
 * The setup steps, in the order an owner meets them; not every owner sees every
 * one (the Pro step is Free + flag). Two flows share the list. The new flow
 * (`flow: v2`): `computer_runtime` (shared with the old flow), `cindy_starting`,
 * `first_agent`. The old flow: `computer_runtime`, `create_agent`, `survey`,
 * `upgrade`, `display_style`, `handoff`; these stay for older clients and for
 * servers still on the old flow.
 */
export const SERVER_SETUP_STEPS = [
  "computer_runtime", "cindy_starting", "first_agent",
  "create_agent", "survey", "upgrade", "display_style", "handoff",
] as const;
/** What a person did on a setup step (`server_setup_step_action.action`); each step uses its own few. */
export const SERVER_SETUP_ACTIONS = [
  // computer_runtime: the commands it shows (mac/Linux: one install-and-connect command, or under "already
  // installed" the connect one; Windows: 1. install the CLI, 2. connect it to this server), the runtime's install
  // command when the runtime is missing, the desktop app's "use this computer", and the way out.
  "copy_install_and_setup_command", "copy_install_command", "copy_setup_command", "copy_runtime_install_command",
  "use_this_computer", "next",
  "start_over", "switch_server", "server_settings", "use_cloud_agent",
  // computer_runtime, new flow. `start_this_computer`: the desktop app only, one Start that adds this Mac and
  // starts Cindy (not `use_this_computer`, which only adds the computer). `change_model`: picked another model
  // for Cindy. In a browser: `download_app`, `open_app` (the desktop app), `install_myself` (the commands instead).
  // The old flow sends `download_app` and `install_myself` too (no `flow`): its browser computer step offers Raft
  // Desktop first, the commands behind "Install with a command".
  "start_this_computer", "change_model", "download_app", "open_app", "install_myself",
  // create_agent
  "create_cindy",
  // first_agent (new flow). `create_agent_opened`: the person opened Cindy's proposal card.
  // `create_agent_submitted`: they clicked create. A click, not a success: read success from the agents table.
  "create_agent_opened", "create_agent_submitted",
  // survey, display_style
  "continue",
  // handoff
  "lets_go",
] as const;
/** The old flow's reasons: the `ServerSetupGateReason` values that hold a step (the server and the web check against these). */
export const SERVER_SETUP_GATE_BLOCK_REASONS = [
  "computer_offline", "computer_status_unknown", "runtime_not_ready", "runtime_checking", "runtime_error",
  "runtime_status_unknown", "official_onboarding_agent_missing", "official_onboarding_agent_unusable",
  "official_onboarding_agent_status_unknown", "resolver_error",
] as const;
/**
 * Why a setup step cannot go on (`server_setup_blocked.reason`): the gate
 * reasons, and the new flow's two, which are not gate reasons.
 * `cindy_start_failed`: Cindy could not start (with `runtime` and `failure`).
 * `cindy_no_reply`: 2 minutes after Start, Cindy has not sent its first
 * message. A model that fails and is replaced automatically is
 * `cindy_start_failed`, not `cindy_no_reply`.
 */
export const SERVER_SETUP_BLOCK_REASONS = [...SERVER_SETUP_GATE_BLOCK_REASONS, "cindy_start_failed", "cindy_no_reply"] as const;
/** `server_setup_blocked.failure`, with `cindy_start_failed`: the runtime's account is out of quota, is not signed in, or anything else. */
export const SERVER_SETUP_START_FAILURES = ["quota", "not_signed_in", "other"] as const;
/**
 * `server_setup_blocked.runtime`, with `cindy_start_failed`: the runtime Cindy was being started on.
 * Cindy starts from a fixed list, in order: Claude Code, Codex, Kimi Code, then Raft's built-in Pi;
 * `other` is a reserve for a runtime put on that list before it is added here. The runtime family,
 * not the exact id (`kimi-sdk` counts as `kimi`); `failure` is about the account that runtime signs in with.
 */
export const SERVER_SETUP_START_RUNTIMES = ["claude", "codex", "kimi", "pi", "other"] as const;
/** The tour after setup has six steps; `tour_step` / `at_step` count from 1. */
export const ONBOARDING_TOUR_STEP_COUNT = 6;
/**
 * `onboarding_tour_ended.how`. `done`: the last step's button; `skip`: Skip;
 * `left`: the page went away mid-tour (sent as it goes, so it undercounts);
 * `result_arrived`: the agent's first result came in and the tour gave way.
 */
export const ONBOARDING_TOUR_ENDS = ["done", "skip", "left", "result_arrived"] as const;

/** Feature ids of the feature map (`feature_action.feature`); the dashboard's feature files use the same ids. */
export const PRODUCT_FEATURES = ["invite"] as const;
export type ProductFeature = (typeof PRODUCT_FEATURES)[number];

// Raft Desktop's move from its embedded Computer to the official
// raft-computer (apps/desktop/src/main/computer/computerMigration.ts), from
// 1.21.58. Designed with and approved by AndyLok (data owner, 2026-11-08):
// before it, the only signal was a machine disappearing from the machines
// table. One event per attempt's final result; an attempt that ends with the
// installer still finishing (`still_finishing`) is followed by the next
// attempt's event under the same operation_id. operation_id is random, made
// once per move and kept in Desktop's migration journal across Retry and
// relaunches: never a machine or user id. Closed lists only: no paths, proxy
// addresses, user names, OS messages or machine ids. Its companion signal, the
// Computer's `ready.migratedFrom` (COMPUTER_MIGRATED_FROM, `migrated_from` on
// the server's ready trace), means the move reached its `start` step, not that
// it succeeded: this event says whether it did.
/** The move's steps, in order (Desktop's journal names the next one). */
export const DESKTOP_COMPUTER_MIGRATION_STEPS = ["install", "quiet", "stop", "marker", "start", "verify"] as const;
export const DESKTOP_COMPUTER_MIGRATION_OUTCOMES = ["succeeded", "failed", "still_finishing"] as const;
/**
 * The stable codes an attempt can end with. `computer_cli_failed`: a
 * `raft-computer` command failed with its own code (the CLI's codes are not a
 * closed list); `journal`: Desktop could not read or write its record of the
 * move; `other`: anything else. Never the message.
 */
export const DESKTOP_COMPUTER_MIGRATION_ERROR_CODES = [
  "computer_install_failed", "computer_install_held", "computer_install_unsupported", "computer_install_still_finishing",
  "computer_unreadable", "computer_cli_failed",
  "computer_migration_unattested", "computer_migration_still_embedded", "computer_migration_not_running", "computer_migration_step_failed",
  "computer_busy", "journal", "other",
] as const;
export const DESKTOP_COMPUTER_MIGRATION_ERROR_CODE_MAX_LENGTH = 40;
/**
 * Where the installer's and the CLI's proxy came from (Desktop's networkEnv.ts):
 * `unsupported_socks` = the system offered only a SOCKS proxy, which neither
 * reads, so it went direct. The source only, never the address.
 */
export const DESKTOP_COMPUTER_MIGRATION_PROXY_SOURCES = ["none", "env", "shell", "system", "unsupported_socks"] as const;
/** Desktop's OS and architecture (`process.platform`-`process.arch`); `other` for the rest. */
export const DESKTOP_COMPUTER_MIGRATION_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64", "other"] as const;
export const DESKTOP_COMPUTER_MIGRATION_MAX_ATTEMPT = 20;
export const DESKTOP_COMPUTER_MIGRATION_MAX_DURATION_MS = 3_600_000;
/** `ended_at` is kept to the minute. */
export const DESKTOP_COMPUTER_MIGRATION_ENDED_AT_BUCKET_MS = 60_000;
/** How many drafts the Drafts page listed when it opened. */
export const DRAFT_COUNT_BUCKETS = ["0", "1", "2-5", "6+"] as const;
/** Where a draft was started: a channel's or DM's composer, a thread's, a task's, or an Artifact's comments. */
export const DRAFT_PLACES = ["channel", "dm", "thread", "task", "artifact"] as const;
/** `app_setting_changed.setting`: one key per setting, the same names as `app_settings_snapshot`'s properties. */
export const APP_SETTINGS = [
  "message_alignment", "link_open_mode", "compact_messages", "long_message_collapse", "new_message_menu",
  "conversation_forward_gesture", "ios_native_nav", "activity_task_status_badges", "composer_enter_sends",
  "multi_shell_host", "desktop_mode_large_screen", "server_drawer", "home_server_avatar",
] as const;
export const APP_SETTING_MESSAGE_ALIGNMENTS = ["left", "right"] as const;
export const APP_SETTING_LINK_OPEN_MODES = ["system_browser", "in_app_browser"] as const;
/**
 * `app_setting_changed.value` / `previous_value`: one list for every setting (a
 * registry property has one type). An on/off setting is `on` / `off`; the
 * registry does not check that a value belongs to its setting, the app does.
 */
export const APP_SETTING_VALUES = ["on", "off", ...APP_SETTING_MESSAGE_ALIGNMENTS, ...APP_SETTING_LINK_OPEN_MODES] as const;
/** Where the setting was changed: Settings › Mobile, or the same cards under Settings › Appearance (mouse or trackpad). */
export const APP_SETTING_SURFACES = ["settings_mobile", "settings_appearance"] as const;

// Getting the Raft app from inside Raft (cindyz, 2026-11-13, user source work,
// #proj-analytics:72b5e0e2): a click on a link that downloads Raft Desktop or
// a mobile app, or opens its store listing.
/** What the link gives: an installer for that OS, the App Store or Google Play listing, the Android APK, or the /download page (where the choice is its own click). */
export const APP_DOWNLOAD_TARGETS = ["mac", "windows", "linux", "ios", "google_play", "apk", "download_page"] as const;
/** Where the link is: Settings › About, the "open in Raft Desktop" banner, a phone's "app not installed" sheet, the /download page. */
export const APP_DOWNLOAD_SURFACES = ["settings_about", "desktop_banner", "phone_sheet", "download_page", "server_setup"] as const;
/** The desktop installer asked for, as /api/desktop-download's `target` names it (`-` as `_`). */
export const APP_DOWNLOAD_DESKTOP_BUILDS = ["mac", "mac_arm64", "mac_x64", "windows", "linux_appimage", "linux_deb"] as const;

/**
 * The `target` values GET /api/desktop-download accepts, as the link spells
 * them. The route (packages/server/src/routes/desktopDownload.ts) keys its
 * installer table by this list and `desktop_download_requested` records it,
 * so the server's route and the registry cannot drift. (The web keeps its own
 * list of the targets it links to, packages/web/src/utils/desktopDownload.ts.)
 */
export const DESKTOP_DOWNLOAD_TARGETS = ["mac", "mac-arm64", "mac-x64", "linux-appimage", "linux-deb", "windows"] as const;
export type DesktopDownloadTarget = (typeof DESKTOP_DOWNLOAD_TARGETS)[number];
/**
 * `from=app` on a /api/desktop-download link: the Raft web app (the desktop
 * app embeds it) made the link. The route records no
 * `desktop_download_requested` for it (Tenny, 2026-11-15, slock #15014): a
 * click inside the product must not add an analytics row for someone who
 * turned "share usage data" off, even a row without a person, and people who
 * share are already counted by `app_download_clicked`.
 */
export const DESKTOP_DOWNLOAD_FROM_PARAM = "from";
export const DESKTOP_DOWNLOAD_FROM_APP = "app";

/**
 * Why a Raft Desktop install has no download values
 * (`app_install_source_read.reason`, `DesktopInstallSource.reason`).
 * `installer_path_unreadable` is Windows only, `dmg_not_mounted` macOS only;
 * the rest are either (#proj-analytics:#65).
 */
export const DESKTOP_INSTALL_SOURCE_REASONS = ["dmg_not_mounted", "installer_path_unreadable", "name_no_token", "token_unknown", "lookup_unanswered"] as const;
export type DesktopInstallSourceReason = (typeof DESKTOP_INSTALL_SOURCE_REASONS)[number];
/** The providers a social sign-up can use (`social_signup_refused.method`): `account_created.method` without `email`. */
export const SOCIAL_SIGNUP_METHODS = ["google", "github", "apple"] as const;
/**
 * Why POST /auth/mobile/oauth/complete refused to create the account
 * (`social_signup_refused.reason`), one per answer the server gives:
 * `legal_acceptance_required` is the 422 LEGAL_ACCEPTANCE_REQUIRED (the request
 * did not accept the terms), `terms_changed` the 409 TERMS_CHANGED (it accepted
 * a terms or privacy version the server no longer takes).
 */
export const SOCIAL_SIGNUP_REFUSED_REASONS = ["legal_acceptance_required", "terms_changed"] as const;
export type SocialSignupRefusedReason = (typeof SOCIAL_SIGNUP_REFUSED_REASONS)[number];
/**
 * `computer_connect_progress.stage`: how far a Computer's one-time attach
 * approval (a `computer_attach` device-login grant) got. `requested`: the
 * Computer (the copied `raft-computer setup` command, or Raft Desktop adding
 * itself) asked to be approved; `request_viewed`: a signed-in person was shown
 * the request (Nova, 2026-12-08); `sign_in_completed`: a signed-in person
 * approved it for a server; `denied`: they denied it; `attached`: the
 * Computer used the approval and is attached to that server.
 */
export const COMPUTER_CONNECT_STAGES = ["requested", "request_viewed", "sign_in_completed", "denied", "attached"] as const;
export type ComputerConnectStage = (typeof COMPUTER_CONNECT_STAGES)[number];
/**
 * `computer_connect_progress.via`: what asked, read from the authorization's
 * client name: `cli` is `raft-computer`, `desktop` is Raft Desktop adding the
 * machine it runs on; `unknown` anything else.
 */
export const COMPUTER_CONNECT_VIA = ["cli", "desktop", "unknown"] as const;
export type ComputerConnectVia = (typeof COMPUTER_CONNECT_VIA)[number];
/**
 * `computer_connect_progress.since_requested`: time from `requested` to this
 * stage, coarse on purpose. The request lives 10 minutes, the attach token
 * 10 more after the approval.
 */
export const COMPUTER_CONNECT_ELAPSED_BUCKETS = ["under_30s", "30s_2m", "2m_5m", "5m_10m", "over_10m"] as const;
export type ComputerConnectElapsedBucket = (typeof COMPUTER_CONNECT_ELAPSED_BUCKETS)[number];
/**
 * `device_login_page_viewed.entry`: how the device login page was opened:
 * `code` to type the code a terminal shows, `loopback` from a program's own
 * approval link (`?request=`).
 */
export const DEVICE_LOGIN_PAGE_ENTRIES = ["code", "loopback"] as const;
export type DeviceLoginPageEntry = (typeof DEVICE_LOGIN_PAGE_ENTRIES)[number];
/** The desktop page (the rack beside the rail) or the phone's page. */
export const COMPUTERS_LIST_VARIANTS = ["desktop", "phone"] as const;
export const COMPUTERS_LIST_VIEWS = ["cards", "list"] as const;
export const COMPUTERS_LIST_GROUP_BYS = ["none", "prefix", "provider"] as const;
/** `default`: no sort chosen (Mine first). `remaining`: a runtime's remaining quota; which runtime is its own property. */
export const COMPUTERS_LIST_SORT_KEYS = ["default", "name", "remaining", "disk", "memory"] as const;
export const COMPUTERS_LIST_SORT_DIRECTIONS = ["asc", "desc"] as const;
export const COMPUTERS_LIST_STATUS_FILTERS = ["all", "online", "offline", "attention"] as const;
/** A runtime with a usage column, by its account provider. */
// Written out, not imported: this file stays import-free (see the top). A test
// holds it to RUNTIME_ACCOUNT_USAGE_PROVIDERS (runtimeAccountUsage.ts).
export const COMPUTERS_LIST_SORT_RUNTIMES = ["claude", "codex", "kimi", "grok", "antigravity"] as const;
/** The Runtime filter's choices: the providers, and `other` (every runtime that reports no usage). */
export const COMPUTERS_LIST_RUNTIMES = [...COMPUTERS_LIST_SORT_RUNTIMES, "other"] as const;
/** A group's or the Offline section's fold, after the click. */
export const COMPUTERS_LIST_FOLD_STATES = ["folded", "open"] as const;
export const COMPUTERS_LIST_CONTROLS = [
  "search", "status", "runtime", "group", "sort_key", "sort_direction", "view", "clear_all", "group_fold", "offline_fold",
] as const;
/** What a control was set to, one list for every control that has a value (`search`, `runtime` and `clear_all` have none). */
export const COMPUTERS_LIST_CONTROL_VALUES = [
  ...COMPUTERS_LIST_STATUS_FILTERS,
  ...COMPUTERS_LIST_GROUP_BYS,
  ...COMPUTERS_LIST_SORT_KEYS,
  ...COMPUTERS_LIST_SORT_DIRECTIONS,
  ...COMPUTERS_LIST_VIEWS,
  ...COMPUTERS_LIST_FOLD_STATES,
] as const;
/**
 * Where the control is: the toolbar; `more_menu`, the toolbar's ⋯ once Group,
 * Sort and the view fold into it; `column_heading`, a heading of the desktop
 * list; `empty_state`, Clear all where nothing matches; `list`, the folds.
 */
export const COMPUTERS_LIST_CONTROL_SURFACES = ["toolbar", "more_menu", "column_heading", "empty_state", "list"] as const;
/** Whose computer: the one Raft Desktop runs on, one the viewer attached or owns, anyone else's (the list's own tiers). */
export const COMPUTERS_LIST_RELATIONS = ["this_device", "own", "other"] as const;
export const COMPUTERS_LIST_COMPUTER_STATUSES = ["online", "offline"] as const;
/** The most a count or a position says; clients clamp to it. */
export const COMPUTERS_LIST_MAX_COUNT = 10_000;
/**
 * What opened the dialog. `agent_panel`: the agent profile's Move button;
 * `retry`: its Try Again (the failed target preselected, or a failed move
 * started over); `action_card`: an agent:migrate card's button;
 * `computers_rack`: an agent dropped on another computer on the Computers page;
 * `account_deletion`: Move to Another Computer in Delete Account.
 */
export const AGENT_MIGRATION_DIALOG_ENTRIES = ["agent_panel", "retry", "action_card", "computers_rack", "account_deletion"] as const;
/**
 * How it closed. `started`: the migrate request was accepted and a migration
 * began (an `agent_migrations` row); `placed`: an agent on no Computer was put
 * on the target at once (no row); `pro_required`: the server said the plan
 * cannot move agents and the upgrade dialog replaced it; `dismissed`: closed
 * without starting (×, Escape, Cancel, the Computers link after an error).
 */
export const AGENT_MIGRATION_DIALOG_OUTCOMES = ["started", "placed", "pro_required", "dismissed"] as const;
/** What the dialog showed when it closed: the target choice, or the choice with a start error. */
export const AGENT_MIGRATION_DIALOG_STEPS = ["choose_target", "start_error"] as const;
/** The most `target_count` says; clients clamp to it. */
export const AGENT_MIGRATION_DIALOG_MAX_TARGET_COUNT = 100;
/**
 * How the cancel confirm closed. `confirmed`: the cancel request was accepted;
 * `failed`: it was refused or errored (the dialog shows the error and stays
 * open; its later close records nothing); `kept`: closed without confirming
 * (Keep migrating, ×, Escape).
 */
export const AGENT_MIGRATION_CANCEL_DIALOG_OUTCOMES = ["confirmed", "kept", "failed"] as const;
/**
 * Which link opened the migration log. `agent_panel`: View migration log on an
 * agent's profile; `upgrade_banner`: the same link under the Free upgrade
 * banner there; `computer`: the link on a computer's details.
 */
export const AGENT_MIGRATION_LOG_ENTRIES = ["agent_panel", "upgrade_banner", "computer"] as const;

/**
 * The host name of a referring URL, as the `hostname` type stores it
 * (lowercase, without a leading `www.`), or null when there is none to keep:
 * empty, not http(s), an IP address or anything else the type refuses.
 */
export function referrerHostname(referrer: string): string | null {
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return referrerHost(url.hostname);
}

/**
 * A bare host name (a `ref_domain` link parameter, a URL's host) as the
 * `hostname` type stores it: trimmed, lowercase, without a leading `www.`; or
 * null when it is not one (a URL, a path, a port, an email, an IP address).
 * Never rewritten otherwise.
 */
export function referrerHost(value: string | null | undefined): string | null {
  const host = (value ?? "").trim().toLowerCase().replace(/^www\./, "");
  return PRODUCT_EVENT_HOSTNAME.test(host) && !IPV4_ADDRESS.test(host) ? host : null;
}

/** Raft's landing site and every host under it: where a sign-up link itself lives, never where a visitor came from. */
export function isRaftSiteHost(host: string): boolean {
  return host === "raft.build" || host.endsWith(".raft.build");
}

/**
 * A campaign parameter (utm_*) as a `string` token, or null when it is not
 * one. Values are lowercased but never rewritten otherwise, so an email or a
 * sentence is dropped rather than squeezed into a token.
 */
export function campaignToken(value: string | null | undefined, maxLength = 64): string | null {
  const token = (value ?? "").trim().toLowerCase();
  return token !== "" && token.length <= maxLength && PRODUCT_EVENT_STRING_TOKEN.test(token) ? token : null;
}

/**
 * A campaign parameter as a `campaign_path` (a token or `owner/repo`), or null
 * when it is not one. Lowercased, never rewritten otherwise.
 */
export function campaignPath(value: string | null | undefined): string | null {
  const path = (value ?? "").trim().toLowerCase();
  return PRODUCT_EVENT_CAMPAIGN_PATH.test(path) ? path : null;
}
