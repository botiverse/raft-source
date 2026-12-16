// Product event registry (RFC-067 §3.2) and runtime validator.
// Client-only constants & sanitisation helpers live in productEventConstants.ts
// so browser/desktop startup bundles tree-shake this registry completely.

import {
  ACTIVITY_ACTIONS,
  ACTIVITY_ACTION_SURFACES,
  AGENT_CREATE_ENTRIES,
  AGENT_MIGRATION_CANCEL_DIALOG_OUTCOMES,
  AGENT_MIGRATION_DIALOG_ENTRIES,
  AGENT_MIGRATION_DIALOG_MAX_TARGET_COUNT,
  AGENT_MIGRATION_DIALOG_OUTCOMES,
  AGENT_MIGRATION_DIALOG_STEPS,
  AGENT_MIGRATION_LOG_ENTRIES,
  APP_DOWNLOAD_DESKTOP_BUILDS,
  APP_DOWNLOAD_SURFACES,
  APP_DOWNLOAD_TARGETS,
  APP_SETTINGS,
  APP_SETTING_LINK_OPEN_MODES,
  APP_SETTING_MESSAGE_ALIGNMENTS,
  APP_SETTING_SURFACES,
  APP_SETTING_VALUES,
  ARTIFACT_COMMENT_ANCHORS,
  ARTIFACT_EVENT_KINDS,
  ARTIFACT_FRAMED_EVENT_KINDS,
  ARTIFACT_FRAME_DURATION_BUCKETS,
  ARTIFACT_FRAME_RESULTS,
  ARTIFACT_MENTION_COUNT_BUCKETS,
  ARTIFACT_OPEN_IN_BROWSER_ACTIONS,
  ARTIFACT_OPEN_IN_BROWSER_SURFACES,
  ARTIFACT_OPEN_SOURCES,
  ARTIFACT_PHONE_STATUS_ACTIONS,
  ARTIFACT_PHONE_STATUS_STATES,
  ARTIFACT_PHONE_TALK_ACTIONS,
  ARTIFACT_PHONE_TALK_SURFACES,
  ARTIFACT_SHARE_TARGETS,
  ARTIFACT_SHARE_WIDEN,
  ARTIFACT_VIEWER_ACTIONS,
  ARTIFACT_VIEWER_SURFACES,
  BILLING_ENTRIES,
  BILLING_PORTAL_FROM,
  CHANNEL_TABS,
  CHANNEL_TAB_SURFACES,
  CHECKOUT_ENTRIES,
  CHECKOUT_OPENED_FROM,
  CLIENT_PLATFORMS,
  COMPUTERS_LIST_COMPUTER_STATUSES,
  COMPUTERS_LIST_CONTROLS,
  COMPUTERS_LIST_CONTROL_SURFACES,
  COMPUTERS_LIST_CONTROL_VALUES,
  COMPUTERS_LIST_GROUP_BYS,
  COMPUTERS_LIST_MAX_COUNT,
  COMPUTERS_LIST_RELATIONS,
  COMPUTERS_LIST_RUNTIMES,
  COMPUTERS_LIST_SORT_DIRECTIONS,
  COMPUTERS_LIST_SORT_KEYS,
  COMPUTERS_LIST_SORT_RUNTIMES,
  COMPUTERS_LIST_VARIANTS,
  COMPUTERS_LIST_VIEWS,
  COMPUTER_CONNECT_ELAPSED_BUCKETS,
  COMPUTER_CONNECT_STAGES,
  COMPUTER_CONNECT_VIA,
  CONFIRM_DIALOGS,
  DEVICE_LOGIN_PAGE_ENTRIES,
  CONVERSATION_HEADER_ACTIONS,
  CONVERSATION_HEADER_CONVERSATIONS,
  CONVERSATION_HEADER_SURFACES,
  DESKTOP_COMPUTER_MIGRATION_ERROR_CODES,
  DESKTOP_COMPUTER_MIGRATION_ERROR_CODE_MAX_LENGTH,
  DESKTOP_COMPUTER_MIGRATION_MAX_ATTEMPT,
  DESKTOP_COMPUTER_MIGRATION_MAX_DURATION_MS,
  DESKTOP_COMPUTER_MIGRATION_OUTCOMES,
  DESKTOP_COMPUTER_MIGRATION_PLATFORMS,
  DESKTOP_COMPUTER_MIGRATION_PROXY_SOURCES,
  DESKTOP_COMPUTER_MIGRATION_STEPS,
  DESKTOP_DOWNLOAD_FROM_APP,
  DESKTOP_DOWNLOAD_TARGETS,
  DESKTOP_INSTALL_SOURCE_REASONS,
  DRAFT_COUNT_BUCKETS,
  DRAFT_PLACES,
  EXTERNAL_AGENT_SETUP_ACTIONS,
  EXTERNAL_AGENT_SETUP_CLOSE_RESULTS,
  EXTERNAL_AGENT_SETUP_METHODS,
  EXTERNAL_AGENT_SETUP_STEPS,
  EXTERNAL_AGENT_SETUP_SURFACES,
  EXTERNAL_CONNECT_HOST_PLANS,
  EXTERNAL_CONNECT_PATHS,
  EXTERNAL_CONNECT_REFUSAL_CODES,
  EXTERNAL_CONNECT_RESULTS,
  EXTERNAL_INVITE_EMAIL_BUCKETS,
  EXTERNAL_INVITE_ENTRIES,
  EXTERNAL_INVITE_FLOWS,
  EXTERNAL_INVITE_SEND_ERROR_CODES,
  EXTERNAL_INVITE_SERVER_BUCKETS,
  EXTERNAL_INVITE_STAGES,
  MESSAGE_ACTIONS,
  MESSAGE_ACTION_SURFACES,
  NATIVE_SETTINGS_PAGE_TABS,
  NAV_DESTINATIONS,
  NAV_SURFACES,
  NOTIFICATION_ACCOUNT_SETTINGS,
  NOTIFICATION_PAUSE_LENGTHS,
  NOTIFICATION_SETTINGS_MOBILE_DELAYS,
  NOTIFICATION_SETTINGS_PREVIEW_MODES,
  NOTIFICATION_SETTING_CHANGES,
  ONBOARDING_FIRST_TASKS,
  ONBOARDING_TOUR_ENDS,
  ONBOARDING_TOUR_STEP_COUNT,
  PAGE_VIEW_ROUTES,
  PAYWALL_GATES,
  PAYWALL_HIT_ACTORS,
  PAYWALL_HIT_VIAS,
  PAYWALL_LIMIT_SIDES,
  PAYWALL_PLANS,
  PAYWALL_SURFACES,
  PAYWALL_VIEWER_ROLES,
  PLAN_BILLING_DIALOGS,
  PRODUCT_EVENT_ACTION_CARD_ACTIONS,
  PRODUCT_EVENT_ACTION_CARD_ERROR_CLASSES,
  PRODUCT_EVENT_ACTION_CARD_TYPES,
  PRODUCT_EVENT_CAMPAIGN_PATH,
  PRODUCT_EVENT_HOSTNAME,
  PRODUCT_EVENT_STRING_TOKEN,
  PRODUCT_EVENT_VERSION,
  PRODUCT_FEATURES,
  PUBLIC_SERVER_VISITORS,
  PUBLIC_SERVER_VISIT_ENTRIES,
  REQUESTED_SERVICE_COMMANDS,
  REQUESTED_SERVICE_KEYS,
  REQUESTED_SERVICE_OUTCOMES,
  SEND_PROMPT_DEFAULT_AGENTS,
  SEND_PROMPT_OUTCOMES,
  SERVER_SETUP_ACTIONS,
  SERVER_SETUP_BLOCK_REASONS,
  SERVER_SETUP_START_FAILURES,
  SERVER_SETUP_START_RUNTIMES,
  SERVER_SETUP_STEPS,
  SETTINGS_PAGE_TABS,
  SIDEBAR_ACTIONS,
  SIDEBAR_ACTION_SURFACES,
  SIDEBAR_ROW_KINDS,
  SOCIAL_SIGNUP_METHODS,
  SOCIAL_SIGNUP_REFUSED_REASONS,
  UNDOABLE_ACTIONS,
  UPGRADE_PROMPT_SURFACES,
  UPLOAD_LIMITS,
  UPLOAD_LIMIT_ENTRIES,
  UPLOAD_SIZE_BANDS,
  WEB_PREVIEW_ACTIONS,
  WEB_PREVIEW_ACTION_SURFACES,
  WEB_PREVIEW_OPEN_VIA,
  WEB_PREVIEW_PLACEMENTS,
} from "./productEventConstants";
import type {
  ProductEventPropertySpec,
  ProductEventSource,
  ProductEventSpec,
} from "./productEventConstants";

export * from "./productEventConstants";

const IPV4_ADDRESS = /^\d+(?:\.\d+){3}$/;

const WEB_CLIENTS = ["web", "desktop"] as const;
const NATIVE_CLIENTS = ["ios", "android", "harmonyos"] as const;
const APP_CLIENTS = [...WEB_CLIENTS, ...NATIVE_CLIENTS] as const;

const PWA_INSTALL_PROPERTIES = {
  platform: { type: "enum", values: ["ios_safari", "ios_other", "android_chromium", "desktop_chromium", "other"] },
  surface: { type: "enum", values: ["notification_center", "ios_instruction_sheet", "settings"] },
  trigger: { type: "enum", values: ["supported_browser", "settings"] },
  display_mode: { type: "enum", values: ["browser", "standalone", "fullscreen", "minimal-ui", "unknown"] },
  session_count_bucket: { type: "enum", values: ["1", "2", "3-5", "6+"] },
  cooldown_state: { type: "enum", values: ["not_dismissed", "dismissed_active", "expired"] },
  outcome: { type: "enum", values: ["accepted", "dismissed"] },
} as const;

const PWA_INSTALL_QUESTION =
  "Does the add-to-home-screen prompt get mobile web users to install the app, and where do they drop off (per platform and surface)?";
const EXTERNAL_AGENT_SETUP_QUESTION =
  "Where do people stop when setting up an external agent: in the dialog, at copying the prompt or the credential, or waiting for the first sign-in, and does it differ by method?";
const EXTERNAL_AGENT_SETUP_REQUESTED_BY = "Grace (2026-11-15, dm:@Grace:739ded2c)";

// Bulk "Change model" on the Computer page (its flag bulk_change_model_web_v0
// is retired, always on; the question below keeps its original wording).
// Contract agreed with John in #raft-botiverse-user-analytics (2026-10-14).
// One random operation_id per dialog open links the four events. Apply is a
// series of ordinary agent updates, so agent PATCH counts are not usage.
// The four *_count results on bulk_model_change_finished are per agent and
// mutually exclusive; they add up to change_count + restart_only_count.
// "Succeeded" means the update / restart request completed, not that the agent
// is now running well.
const BULK_MODEL_CHANGE_QUESTION =
  "Do people use bulk Change model, and does it finish? (Decides whether to widen the bulk_change_model_web_v0 trial.)";
const BULK_MODEL_CHANGE_REVIEW = "cindyz; contract reviewed with John (2026-10-14)";
const BULK_MODEL_CHANGE_OPERATION = { type: "string", maxLength: 36 } as const;

// Public Server visit counts. Written by the server from
// POST /api/public-visits/:slug (never from a client batch), so anonymous
// visitors count too. Named `public_page_*`: what happens ON the public page,
// not "a public channel" (cindyz, 2026-10-15; renamed before any prod data).
// An in-app event about a channel says which kind it is with `channel_scope`
// (public_page / members / private), never with a channel id. Design reviewed in #proj-analytics (Tenny, 2026-10-14):
// rows carry no IP, cookie or visitor id; analytics_id only for a signed-in
// visitor who shares usage data. `visitor` is decided by the server.
//
// Where visits come from (cindyz, 2026-10-14): only on the view that opened
// the tab (`entry: landing`) — the referring site (the server keeps only the
// registrable domain, publicVisitCounts.referrerSite) and the utm_source /
// utm_medium / utm_campaign of the landing link. Never the full referring URL.
// Which channel was opened: the public channel's id.
//
// Visitor id (cindyz / Tenny, 2026-10-14): a
// logged-out visitor who accepts the page's cookie banner sends a random id.
// It is personal data and never goes into these rows: the server writes it to
// product.public_visitors (395-day retention) under the visit's uuid.
const PUBLIC_SERVER_VISIT_QUESTION =
  "After a server goes public, how often is its public page visited, where do visits come from, and which channels are opened, by anonymous vs signed-in visitors? (Counts, not people.)";
const PUBLIC_SERVER_VISIT_REVIEW = "cindyz; contract reviewed with John, endpoint with Tenny (2026-10-14)";
const CAMPAIGN_TOKEN = { type: "string", maxLength: 64 } as const;

// First journey batch, reviewed with Vivian / meichen in
// #raft-botiverse-user-analytics (2026-10-05). Outcomes (an agent exists) stay
// database facts; these record only the path.
const JOURNEY_REVIEW = "nova; reviewed by Vivian/meichen (2026-10-05)";
const NAV_ENTRY_SOURCES = APP_CLIENTS;

// Entry-level tracking (xxchan, 2026-10-23, #proj-analytics:11ec2a34: "几乎所有的这种入口级功能都应该有"):
// one event per area of the screen, each with fixed values, no ids or text, so
// the interface usage view (report Artifact) can place every entry. Coverage per
// entry: docs/analytics/product-events.md "Entry-level events".
const ENTRY_LEVEL_REQUESTED_BY = "xxchan (2026-10-23, #proj-analytics:11ec2a34)";

// Upgrade path (requested by cindyz, 2026-10-19; measurement contract reviewed
// by meichen, 2026-10-20): which upgrade
// prompts Free owners see and act on, and whether that reaches Stripe checkout. Only
// the path: a paid upgrade stays the `subscriptions` row, so there is no "checkout
// returned" event. `surface` grows as more prompts are instrumented.
const UPGRADE_PATH_QUESTION =
  "Do Free owners who see an upgrade prompt act on it and go on to start Stripe checkout, and which prompt works? (Paid conversion stays the subscriptions table.)";
const UPGRADE_PATH_REVIEW = "cindyz (2026-10-19); measurement contract reviewed by meichen (2026-10-20)";
const PAYWALL_QUESTION =
  "Which paywalls do people hit, as owner, admin or member, and what do they do next? (Decides which paywall to fix first.)";
const BILLING_QUESTION =
  "Which paywalls lead owners to pay, and how do they set seats and billing interval when they buy? (Upgrade funnel and first-purchase seat default.)";
const BILLING_REQUESTED_BY = "xxchan (2026-10-20, via Till)";
const BILLING_INTERVAL = { type: "enum", values: ["monthly", "annual"], required: true } as const;
const BILLING_ENTRY = { type: "enum", values: BILLING_ENTRIES, required: true } as const;
/**
 * The checkout events' `surface` (cindyz, #proj-commercial:#22): an upgrade
 * an Artifact led to reads apart from one an attachment upload did.
 */
const CHECKOUT_SURFACE = { type: "enum", values: PAYWALL_SURFACES } as const;
const BILLING_CHECKOUT_PROPERTIES = {
  entry: BILLING_ENTRY,
  billing_interval: BILLING_INTERVAL,
  seat_quantity: { type: "integer", required: true },
  /** The seat count the page proposed; absent from older clients. */
  default_seat_quantity: { type: "integer" },
  /** The server had a Stripe customer before (bought, then cancelled). */
  returning_customer: { type: "boolean", required: true },
  /** What opened the upgrade dialog, when not a paywall (CHECKOUT_OPENED_FROM); absent otherwise and from older clients. */
  opened_from: { type: "enum", values: CHECKOUT_OPENED_FROM },
  /** The surface the paywall that opened the dialog was on (PAYWALL_SURFACES); absent otherwise and from older clients. */
  surface: CHECKOUT_SURFACE,
} as const;

// Prepaid Pro (task #19, #proj-commercial): its own events, so the
// subscription checkout counts above keep meaning subscriptions.
const BILLING_PREPAID_CHECKOUT_PROPERTIES = {
  entry: BILLING_ENTRY,
  /** 1 or 12. */
  months: { type: "integer", required: true },
  seat_quantity: { type: "integer", required: true },
  /** The seat count the page proposed; absent from older clients. */
  default_seat_quantity: { type: "integer" },
  /** Bought while prepaid time or its grace days were left: the period continues from the paid end. */
  renewal: { type: "boolean", required: true },
  opened_from: { type: "enum", values: CHECKOUT_OPENED_FROM },
  /** The surface the paywall that opened the dialog was on (PAYWALL_SURFACES); absent otherwise and from older clients. */
  surface: CHECKOUT_SURFACE,
} as const;

/** Seats added to prepaid time mid-period (task #19 PR4). */
const BILLING_PREPAID_SEATS_CHECKOUT_PROPERTIES = {
  entry: BILLING_ENTRY,
  /** Seats added. */
  seat_quantity: { type: "integer", required: true },
  /** Seats the prepaid time had before. */
  previous_seat_quantity: { type: "integer", required: true },
  /** Days charged: from now to the end of the paid time, a started day counted whole. */
  days: { type: "integer", required: true },
  opened_from: { type: "enum", values: CHECKOUT_OPENED_FROM },
} as const;
const PLAN_BILLING_QUESTION =
  "On Plan & Billing, which dialogs do owners and admins open and how many finish, and how many owners schedule a cancellation, withdraw it, or open Stripe's billing portal?";
const PLAN_BILLING_REQUESTED_BY = "cindyz (2026-10-30, #proj-commercial:94664f92)";
const BILLING_CANCELLATION_PROPERTIES = {
  entry: BILLING_ENTRY,
  /** The seats the subscription had, as in billing_seats_updated. */
  seat_quantity: { type: "integer", required: true },
  billing_interval: BILLING_INTERVAL,
} as const;
const PLAN_BILLING_DIALOG_PROPERTIES = {
  dialog: { type: "enum", values: PLAN_BILLING_DIALOGS, required: true },
  entry: BILLING_ENTRY,
  viewer_role: { type: "enum", values: PAYWALL_VIEWER_ROLES, required: true },
} as const;

// Workspace Artifacts (xxchan, 2026-10-26, #proj-workspace:7c500d89): where
// people open Artifacts and whether they come back, which viewer features they
// use, whether they comment and share, whether saving an attachment and the
// legacy import are used, and whether framed pages open fast. Sent by the web
// Artifacts UI, which only renders with workspace_artifacts_v0 on. Fixed values
// only: never an Artifact's id, title, name, path or content. Coverage per
// event: docs/analytics/product-events.md "Workspace Artifacts".
const ARTIFACTS_REQUESTED_BY = "xxchan (2026-10-26, #proj-workspace:7c500d89)";
const ACTION_CARD_REQUESTED_BY = "cindyz (2026-10-26, #proj-analytics:69ac4304)";

// New features without a "did people use it" signal (AndyLok, #proj-o11y:#16; #proj-analytics:#17).
const FEATURE_GAPS_REQUESTED_BY = "AndyLok (2026-10-31, #proj-o11y:#16)";
const NOTIFICATION_LEVEL_QUESTION =
  "Which notification levels do people choose for a server and for single channels, and how often do they mute a conversation?";
const CONFIRM_UNDO_QUESTION =
  "Do people go through with the actions we ask them to confirm, and how often do they undo one they could undo?";
// The account-wide notification settings (Settings › Notifications: pause and
// quiet hours, content), which had no signal but the current row (cindyz,
// 2026-11-09, #proj-analytics:fbb8f05c).
const NOTIFICATION_SETTINGS_REQUESTED_BY = "cindyz (2026-11-09, #proj-analytics:fbb8f05c)";

// The new-user journey (#proj-onboarding:#2, Ferry; spec onboarding-events-spec):
// the steps before a person has a server are recorded by the server, since the
// web cannot send client events without one; the setup steps after it by the web.
const ONBOARDING_REQUESTED_BY = "Ferry (2026-10-31, #proj-onboarding:#2)";
const ONBOARDING_ACCOUNT_QUESTION =
  "Where do new accounts stop between signing up and having a server (verification email, identity, first server), how long does each step take, and on which client?";
const ONBOARDING_SETUP_QUESTION =
  "Which server setup step do new owners stop at (connecting a computer, Cindy, the first agent, the survey, the handoff), what did they do there, and what blocked them?";
const ACCOUNT_EVENT_PLATFORM = { type: "enum", values: [...CLIENT_PLATFORMS, "unknown"], required: true } as const;
// External channel invites (cindyz via Warden/Nova, 2026-11-11, #wg-rbac:#60 / #proj-analytics:51bc46e0):
// the invite emails a host sends, the invite link opened signed out, and the invitee opening the invite page.
const EXTERNAL_INVITE_REQUESTED_BY = "cindyz via Warden/Nova (2026-11-11, #wg-rbac:#60 / #proj-analytics:51bc46e0)";
const EXTERNAL_INVITE_QUESTION =
  "How many external channel invite emails do hosts send and resend, how many does the mail provider take, how many invites have their link opened, and when invitees open the invite page, which ways of joining are they offered?";
// The host's side of the same flow, from the web (cindyz via Warden/Nova, 2026-11-12, #wg-rbac:db8d6e83):
// Invite People Outside <server> on a channel, and Create Channel's External choice.
const EXTERNAL_INVITE_FLOW_REQUESTED_BY = "cindyz via Warden/Nova (2026-11-12, #wg-rbac:db8d6e83)";
const EXTERNAL_INVITE_FLOW_QUESTION =
  "How many owners and admins open the invite-people-outside flow and from which entry, how many reach the review, how do their sends end, and at which stage do they leave?";
const EXTERNAL_INVITE_FLOW = { type: "enum", values: EXTERNAL_INVITE_FLOWS, required: true } as const;
// The end of each attempt to join or connect to an external channel (cindyz via Warden,
// 2026-11-12, #wg-rbac:db8d6e83): which way, whether it worked, and which rule stopped it.
const EXTERNAL_CONNECT_REQUESTED_BY = "cindyz via Warden (2026-11-12, #wg-rbac:db8d6e83)";
const EXTERNAL_CONNECT_QUESTION =
  "When someone tries to join or connect to an external channel, which way did they try, did it work, and if not, which rule stopped them?";
// The redesigned onboarding (stdrc via Ferry, 2026-11-14, onboarding redesign, dm thread with Nova):
// a first screen before the account exists, three setup steps, then a tour. Registered ahead
// of the flow: nothing sends these values until it ships.
const ONBOARDING_V2_REQUESTED_BY = "stdrc via Ferry (2026-11-14, onboarding redesign, dm thread with Nova)";
const ONBOARDING_TOUR_QUESTION =
  "How far do new owners get through the tour after setup, and how does it end (finished, skipped, left, or the agent's first result arriving)?";
const SERVER_SETUP_STEP = { type: "enum", values: SERVER_SETUP_STEPS, required: true } as const;
/**
 * `v2` on the new flow's events; absent on the old flow's. `computer_runtime`
 * is a step of both flows and the new flow rolls out behind a flag, so a date
 * cannot tell them apart.
 */
const SERVER_SETUP_FLOW = { type: "enum", values: ["v2"] } as const;
const ONBOARDING_TOUR_STEP = { type: "integer", min: 1, max: ONBOARDING_TOUR_STEP_COUNT, required: true } as const;
/**
 * `true` when the setup page runs inside the mobile app (mobile_server_setup_v1:
 * the app opens this web onboarding in a WebView, with its `raft-onboarding-v1`
 * context or on the app-only `/s/:slug/onboarding?generation=…` surface);
 * absent in a browser and in Desktop.
 */
const SERVER_SETUP_NATIVE_HOST = { type: "boolean" } as const;

// Gated features without a server record (tygg, 2026-11-08, #proj-o11y:a5f3094f:
// how much each partly enabled feature is used; AndyLok counts it). Only those
// whose use leaves nothing on the server: Drafts live in the browser, and the
// agents' read faces are a display. The rest are counted from Postgres and
// traces (docs/analytics/product-events.md, "Gated features").
const GATED_FEATURES_REQUESTED_BY = "tygg (2026-11-08, #proj-o11y:a5f3094f); counted by AndyLok";

// The native apps' device settings (Settings › Mobile on a phone; the same
// cards under Settings › Appearance with a mouse or trackpad). artin via Lagoon,
// approved by Nova (2026-11-14, #proj-mobile). Enums and booleans only.
const APP_SETTINGS_REQUESTED_BY = "artin via Lagoon, approved by Nova (2026-11-14, #proj-mobile)";

// The Computers page (/computers; cindyz, 2026-11-12, #proj-analytics:a559ea75):
// which filters, groupings and default sort the page needs. A snapshot of what
// the page showed when it opened, each control the person changed, and each
// computer they opened. Enums, booleans and counts only: no computer id, name
// or host name, and never the search text or its length.
const COMPUTERS_LIST_REQUESTED_BY = "cindyz (2026-11-12, #proj-analytics:a559ea75)";

// Move an Agent to another Computer (or to the cloud): the dialog's funnel
// before a move starts (cindyz, 2026-11-22). The server's `agent_migrations`
// table already holds every started move and its outcome, and `paywall_*` the
// Free server's `agent_migration` gate; these say how many people open the
// dialog, from where, and whether they start or leave. Never an agent,
// computer or server id.
const AGENT_MIGRATION_DIALOG_QUESTION =
  "How many people open the Move to another computer dialog, from where, and how many start a move rather than leave? (agent_migrations holds only the moves that started.)";
const AGENT_MIGRATION_DIALOG_REQUESTED_BY = "cindyz (2026-11-22)";
const AGENT_MIGRATION_DIALOG_ENTRY = { type: "enum", values: AGENT_MIGRATION_DIALOG_ENTRIES, required: true } as const;

// The confirm before a running move is canceled (AgentMigrationCancelDialog),
// and the server's migration log opened from its links (cindyz, 2026-11-22).
// `agent_migrations` says which moves ended canceled, not how many people
// reached the confirm and kept the move; `page_viewed` has no route for the
// log (/migrations), and these say where it was opened from. Never an agent,
// computer or server id.
const AGENT_MIGRATION_CANCEL_DIALOG_QUESTION =
  "How many people open the confirm to cancel a running move, and how many confirm, keep the move, or hit an error? (agent_migrations holds only the moves that ended canceled.)";
const AGENT_MIGRATION_LOG_QUESTION =
  "How often do owners and admins open the migration log, and from which link (an agent's profile, under the Free upgrade banner, or a computer)?";
const AGENT_MIGRATION_CANCEL_AND_LOG_REQUESTED_BY = "cindyz (2026-11-22)";
/** A move to the cloud (canceled only before the switch), not between computers. */
const AGENT_MIGRATION_CANCEL_HOSTED = { type: "boolean", required: true } as const;

export const PRODUCT_EVENT_REGISTRY = {
  // New accounts (xxchan, 2026-10-22, task #13): on which client people sign
  // up, how, and whether an invite brought them. The cohort start for "new
  // users"; the client is what the signup request said (X-Raft-Client-Platform),
  // `unknown` when it did not. Nothing that identifies the person.
  // utm_* (artin / Edgar, 2026-11-13, #triage:#363): the campaign link that
  // brought a web sign-up, as the web app's landing URL carried it; absent
  // when there was none, on company SSO and on native sign-ups. `utm_campaign`
  // may be a partner's repository path (`owner/repo`).
  // referrer_domain (cindyz, 2026-11-13, #proj-analytics:72b5e0e2): the
  // external site the visitor was on before Raft's landing site, which passes
  // it on the sign-up link as `ref_domain`. Stored as on public_page_viewed
  // (the registrable domain); absent when unknown, for Raft's own hosts, on
  // company SSO and on native sign-ups.
  // first_task (stdrc via Ferry, 2026-11-14, onboarding redesign): how the
  // person wrote the one thing they want done on the new flow's first screen,
  // shown before the account exists (app.raft.build/signup, the desktop app's
  // and the mobile app's first screen); submitted with the sign-up, like the
  // campaign values (ONBOARDING_FIRST_TASKS). Absent when that screen was not
  // shown (the old flow, company SSO), and also when a client showed it but
  // does not send the value yet (the mobile app's native sign-up). Never the text.
  account_created: {
    question: "On which client do new accounts sign up, with which method, did an invite bring them, and which campaign link or referring site brought the sign-up? (Where new users come from; the start of new-user cohorts.)",
    requestedBy: "xxchan (2026-10-22, task #13); artin / Edgar (2026-11-13, #triage:#363); cindyz (2026-11-13, user source work, #proj-analytics:72b5e0e2)",
    sources: ["server"],
    properties: {
      platform: { type: "enum", values: [...CLIENT_PLATFORMS, "unknown"], required: true },
      method: { type: "enum", values: ["email", "google", "github", "apple"], required: true },
      invited: { type: "boolean", required: true },
      utm_source: CAMPAIGN_TOKEN,
      utm_medium: CAMPAIGN_TOKEN,
      utm_campaign: { type: "campaign_path" },
      referrer_domain: { type: "hostname" },
      first_task: { type: "enum", values: ONBOARDING_FIRST_TASKS },
    },
  },
  // The verification email of an email signup went out, at signup or on "Resend": whether the
  // provider took it, or (resend) the cooldown refused it. Social signups are verified by the
  // provider and get none.
  email_verification_sent: {
    question: ONBOARDING_ACCOUNT_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      trigger: { type: "enum", values: ["signup", "resend"], required: true },
      result: { type: "enum", values: ["sent", "failed", "rate_limited"], required: true },
      platform: ACCOUNT_EVENT_PLATFORM,
    },
  },
  // An email signup's address was verified (the link or the pasted code); the platform is the
  // client that opened the link, not necessarily the one that signed up.
  email_verified: {
    question: ONBOARDING_ACCOUNT_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: ["server"],
    properties: { platform: ACCOUNT_EVENT_PLATFORM },
  },
  // The person finished identity setup (name and @handle), once per account.
  account_profile_completed: {
    question: ONBOARDING_ACCOUNT_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: ["server"],
    properties: { platform: ACCOUNT_EVENT_PLATFORM },
  },
  // A server was created; its creator is the owner. `first_server`: they owned no server before.
  server_created: {
    question: ONBOARDING_ACCOUNT_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      first_server: { type: "boolean", required: true },
      platform: ACCOUNT_EVENT_PLATFORM,
    },
  },
  // One per external channel invite email handed to the mail provider, on a first send and
  // on a resend, counted for the host server and the person who sent it. `result`: whether
  // the provider took it. A send the daily cap or a plan limit refuses attempts no email
  // and records nothing (a resend has no cooldown, so there is no `rate_limited`). Never
  // the address, its domain, the invite or the channel.
  external_invite_email_sent: {
    question: EXTERNAL_INVITE_QUESTION,
    requestedBy: EXTERNAL_INVITE_REQUESTED_BY,
    sources: ["server"],
    properties: {
      trigger: { type: "enum", values: ["send", "resend"], required: true },
      result: { type: "enum", values: ["sent", "failed"], required: true },
    },
  },
  // The signed-in invitee was shown an open invite's page (GET /api/external-invites/:token
  // answered 200 to the invited account), once per person, invite and UTC day. No server:
  // the row carries no `server_id` (the invitee is not in the host server, and the host is
  // not theirs to be counted under), nor the invite, the channel or the inviter. The
  // `*_offered` booleans say which ways of joining that answer offered: as a Guest, a
  // server they own or administer (connect now), a server they are only a member of (ask
  // its owner or admin), a new server. `new_account`: the account was created less than 24
  // hours before the view; the server does not record which invite, if any, an account was
  // created for, so this is the nearest fact it has.
  external_invite_page_viewed: {
    question: EXTERNAL_INVITE_QUESTION,
    requestedBy: EXTERNAL_INVITE_REQUESTED_BY,
    sources: ["server"],
    properties: {
      guest_offered: { type: "boolean", required: true },
      connect_offered: { type: "boolean", required: true },
      request_approval_offered: { type: "boolean", required: true },
      new_server_offered: { type: "boolean", required: true },
      new_account: { type: "boolean", required: true },
    },
  },
  // The host's invite flow became visible: Invite People Outside <server> opened on a
  // channel, or Create Channel showed External (opened with it chosen, or the first time
  // it was picked; once per dialog).
  external_invite_opened: {
    question: EXTERNAL_INVITE_FLOW_QUESTION,
    requestedBy: EXTERNAL_INVITE_FLOW_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      flow: EXTERNAL_INVITE_FLOW,
      entry: { type: "enum", values: EXTERNAL_INVITE_ENTRIES, required: true },
    },
  },
  // The review was shown after the addresses were checked (each time). Buckets, never
  // counts: `emails` the addresses the send would act on, `servers` the person's own
  // servers checked. `history_warning_shown`: the stage before said earlier messages
  // would be seen; `becomes_private`: the review said the channel becomes private.
  external_invite_reviewed: {
    question: EXTERNAL_INVITE_FLOW_QUESTION,
    requestedBy: EXTERNAL_INVITE_FLOW_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      flow: EXTERNAL_INVITE_FLOW,
      emails: { type: "enum", values: EXTERNAL_INVITE_EMAIL_BUCKETS, required: true },
      servers: { type: "enum", values: EXTERNAL_INVITE_SERVER_BUCKETS, required: true },
      history_warning_shown: { type: "boolean", required: true },
      becomes_private: { type: "boolean", required: true },
    },
  },
  // The review's Send (Create Channel: Create and Invite) settled. `partial`: it answered,
  // but some of the person's own servers were refused or could not be connected.
  // `error_code` only with `failed`; `upgrade_offered`: the error shown offers Upgrade.
  external_invite_send_finished: {
    question: EXTERNAL_INVITE_FLOW_QUESTION,
    requestedBy: EXTERNAL_INVITE_FLOW_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      flow: EXTERNAL_INVITE_FLOW,
      result: { type: "enum", values: ["sent", "partial", "failed"], required: true },
      error_code: { type: "enum", values: EXTERNAL_INVITE_SEND_ERROR_CODES },
      upgrade_offered: { type: "boolean", required: true },
    },
  },
  // The flow ended, at most once per `external_invite_opened`: where the person was, and
  // whether a send of this opening had gone through (`sent` or `partial`).
  external_invite_closed: {
    question: EXTERNAL_INVITE_FLOW_QUESTION,
    requestedBy: EXTERNAL_INVITE_FLOW_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      flow: EXTERNAL_INVITE_FLOW,
      stage: { type: "enum", values: EXTERNAL_INVITE_STAGES, required: true },
      sent: { type: "boolean", required: true },
    },
  },
  // One row each time an attempt to join or connect to an external channel finishes,
  // successful or not: the request that made it (one per server a multi-connect chose),
  // and the worker's settlement of one answered `connecting` (`async`). No dedupe. Never
  // the invite or its token, the channel, the host server on an invitee's row, server
  // names or the error text. `host_plan` is read after the answer, wherever the host is
  // known. Nothing for an attempt on a host whose product analytics is off.
  // docs/analytics/product-events.md "Joining and connecting to an external channel".
  external_channel_connect_finished: {
    question: EXTERNAL_CONNECT_QUESTION,
    requestedBy: EXTERNAL_CONNECT_REQUESTED_BY,
    sources: ["server"],
    properties: {
      path: { type: "enum", values: EXTERNAL_CONNECT_PATHS, required: true },
      result: { type: "enum", values: EXTERNAL_CONNECT_RESULTS, required: true },
      /** With `refused` only (EXTERNAL_CONNECT_REFUSAL_CODES). */
      refusal_code: { type: "enum", values: EXTERNAL_CONNECT_REFUSAL_CODES },
      /** A limit refusal's side (PAYWALL_LIMIT_SIDES), as on paywall_hit and the span. */
      limit_side: { type: "enum", values: PAYWALL_LIMIT_SIDES },
      /** The background worker finished it. */
      async: { type: "boolean", required: true },
      /** The request chose more than one server. */
      multi: { type: "boolean", required: true },
      host_plan: { type: "enum", values: EXTERNAL_CONNECT_HOST_PLANS },
    },
  },
  // The signed-out invite link's page was opened: GET /api/external-invites/:token/preview
  // answered 200, at most once per invite, UTC day and likely_bot (Nova's contract, Tenny's conditions,
  // #wg-rbac:#60). Counts invites whose link was opened that day, not people: no
  // analytics_id, no server_id, nothing of the invite (the dedupe key, the day, a hash of the
  // invite id and likely_bot, lives only in Redis and the process for 26 hours). At most two
  // rows per invite and day: one likely a bot's, one not. `likely_bot`: a rough
  // judgment from the User-Agent, which is never kept. Nothing for an invite whose host has
  // product analytics off.
  external_invite_link_opened: {
    question: EXTERNAL_INVITE_QUESTION,
    requestedBy: EXTERNAL_INVITE_REQUESTED_BY,
    sources: ["server"],
    properties: {
      likely_bot: { type: "boolean", required: true },
    },
  },
  // A setup step was on screen, once per step per page load.
  server_setup_step_shown: {
    question: ONBOARDING_SETUP_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { step: SERVER_SETUP_STEP, native_host: SERVER_SETUP_NATIVE_HOST, flow: SERVER_SETUP_FLOW },
  },
  // A button on a setup step. `os` only for the computer commands (the tab they were copied from).
  // `name_changed` / `channel_changed` / `description_changed`: only with `create_agent_submitted`,
  // whether the person changed what Cindy proposed; never the content.
  server_setup_step_action: {
    question: ONBOARDING_SETUP_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      step: SERVER_SETUP_STEP,
      action: { type: "enum", values: SERVER_SETUP_ACTIONS, required: true },
      os: { type: "enum", values: ["mac_linux", "windows"] },
      native_host: SERVER_SETUP_NATIVE_HOST,
      flow: SERVER_SETUP_FLOW,
      name_changed: { type: "boolean" },
      channel_changed: { type: "boolean" },
      description_changed: { type: "boolean" },
    },
  },
  // A setup step cannot go on for this reason, once per step and reason per page load.
  // `runtime` and `failure`: only with `cindy_start_failed` (SERVER_SETUP_START_RUNTIMES,
  // SERVER_SETUP_START_FAILURES).
  server_setup_blocked: {
    question: ONBOARDING_SETUP_QUESTION,
    requestedBy: ONBOARDING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      step: SERVER_SETUP_STEP,
      reason: { type: "enum", values: SERVER_SETUP_BLOCK_REASONS, required: true },
      native_host: SERVER_SETUP_NATIVE_HOST,
      flow: SERVER_SETUP_FLOW,
      runtime: { type: "enum", values: SERVER_SETUP_START_RUNTIMES },
      failure: { type: "enum", values: SERVER_SETUP_START_FAILURES },
    },
  },
  // A step of the tour after setup was on screen (the new flow; the mobile app shows the
  // tour in its WebView, as it does the setup steps). `tour_step`, not `step`: a number here,
  // while the setup events' `step` is a name.
  onboarding_tour_step_shown: {
    question: ONBOARDING_TOUR_QUESTION,
    requestedBy: ONBOARDING_V2_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { tour_step: ONBOARDING_TOUR_STEP, native_host: SERVER_SETUP_NATIVE_HOST },
  },
  // The tour ended on `at_step`, and how (ONBOARDING_TOUR_ENDS). `left` is sent as the
  // page goes away, so some are lost: it undercounts.
  onboarding_tour_ended: {
    question: ONBOARDING_TOUR_QUESTION,
    requestedBy: ONBOARDING_V2_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      at_step: ONBOARDING_TOUR_STEP,
      how: { type: "enum", values: ONBOARDING_TOUR_ENDS, required: true },
      native_host: SERVER_SETUP_NATIVE_HOST,
    },
  },
  // A person set a notification level (PUT /api/notification-levels, every client), when it changed.
  // `default`: a channel follows its server again (the picker's server level or "Reset to Default").
  notification_level_changed: {
    question: NOTIFICATION_LEVEL_QUESTION,
    requestedBy: FEATURE_GAPS_REQUESTED_BY,
    sources: ["server"],
    properties: {
      scope: { type: "enum", values: ["server", "channel"], required: true },
      level: { type: "enum", values: ["all", "mentions", "none", "default"], required: true },
    },
  },
  // A person muted or unmuted a conversation's Activity (PATCH /api/channels/:id/notification-settings).
  conversation_mute_changed: {
    question: NOTIFICATION_LEVEL_QUESTION,
    requestedBy: FEATURE_GAPS_REQUESTED_BY,
    sources: ["server"],
    properties: {
      muted: { type: "boolean", required: true },
      kind: { type: "enum", values: ["channel", "dm"], required: true },
    },
  },
  // A person changed an account-wide notification setting (PATCH
  // /api/me/notification-settings, every client), one event per setting the
  // write changed. Account level: no server. `change`: pause, quiet_hours and
  // sound (on / off; `edited` for a moved pause or quiet-hours window).
  // `pause_length`: a new or moved pause. `preview` / `mobile_delay`: the new value.
  notification_settings_changed: {
    question: "Do people use pause and quiet hours, and how do they set notification preview, sound and phone alerts?",
    requestedBy: NOTIFICATION_SETTINGS_REQUESTED_BY,
    sources: ["server"],
    properties: {
      setting: { type: "enum", values: NOTIFICATION_ACCOUNT_SETTINGS, required: true },
      change: { type: "enum", values: NOTIFICATION_SETTING_CHANGES },
      pause_length: { type: "enum", values: NOTIFICATION_PAUSE_LENGTHS },
      preview: { type: "enum", values: NOTIFICATION_SETTINGS_PREVIEW_MODES },
      mobile_delay: { type: "enum", values: NOTIFICATION_SETTINGS_MOBILE_DELAYS },
    },
  },
  // A confirm dialog for a dangerous action closed: confirmed, or cancelled (Cancel, Escape, outside).
  confirm_dialog_closed: {
    question: CONFIRM_UNDO_QUESTION,
    requestedBy: FEATURE_GAPS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      dialog: { type: "enum", values: CONFIRM_DIALOGS, required: true },
      result: { type: "enum", values: ["confirmed", "cancelled"], required: true },
    },
  },
  // A toast offered to undo an action just taken.
  undo_offered: {
    question: CONFIRM_UNDO_QUESTION,
    requestedBy: FEATURE_GAPS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { action: { type: "enum", values: UNDOABLE_ACTIONS, required: true } },
  },
  // The person pressed the toast's Undo. `superseded`: the role had changed again meanwhile, so nothing was undone.
  undo_used: {
    question: CONFIRM_UNDO_QUESTION,
    requestedBy: FEATURE_GAPS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      action: { type: "enum", values: UNDOABLE_ACTIONS, required: true },
      result: { type: "enum", values: ["undone", "superseded", "failed"], required: true },
    },
  },
  /**
   * A pending card this person can act on was on screen (half of it in view),
   * once per card per page load: the base of the card funnel.
   */
  action_card_shown: {
    question: "How many of the people who could act on an agent's card saw it? (The base for how many open it and get it done.)",
    requestedBy: ACTION_CARD_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      action_type: { type: "enum", values: PRODUCT_EVENT_ACTION_CARD_TYPES, required: true },
    },
  },
  /**
   * One step of a card's funnel, written by the server next to its Postgres
   * row (`action_card.<action>`) and only when that row is written. The
   * client reports `open`, `dismiss` and the dialog flows' attempt and fail
   * (`reported_by: client`, after the server checks the card and the person
   * may see it); the server alone records `execute_success`, so a client
   * cannot make up a success.
   */
  action_card_action: {
    question: "Do people act on the cards agents prepare for them: which card types get opened, done, dismissed or fail, and on which client?",
    requestedBy: ACTION_CARD_REQUESTED_BY,
    sources: ["server"],
    properties: {
      action: { type: "enum", values: PRODUCT_EVENT_ACTION_CARD_ACTIONS, required: true },
      action_type: { type: "enum", values: PRODUCT_EVENT_ACTION_CARD_TYPES, required: true },
      reported_by: { type: "enum", values: ["client", "server"], required: true },
      /** Only on `execute_fail`. */
      error_class: { type: "enum", values: PRODUCT_EVENT_ACTION_CARD_ERROR_CLASSES },
      /** The client a client-reported step came from (X-Raft-Client-Platform); absent on server-recorded steps. */
      platform: { type: "enum", values: [...CLIENT_PLATFORMS, "unknown"] },
    },
  },
  /**
   * An agent named a service this server cannot give it, at most once a UTC
   * day per server, agent, service and outcome (retries add nothing). An
   * agent's event: no analytics_id. A name that resolves to an app on the
   * server (usable, suspended, or an MCP App) records nothing.
   */
  integration_service_requested: {
    question: "Which services do agents ask for that Raft does not offer, or that the server has not installed? (Decides what the Apps page shows first and which apps to add.)",
    requestedBy: "AppFather (2026-11-15, dm task #2)",
    sources: ["server"],
    properties: {
      service: { type: "enum", values: [...REQUESTED_SERVICE_KEYS, "other"], required: true },
      outcome: { type: "enum", values: REQUESTED_SERVICE_OUTCOMES, required: true },
      command: { type: "enum", values: REQUESTED_SERVICE_COMMANDS, required: true },
    },
  },
  page_viewed: {
    question: "Which parts of the Raft app do people use, and how often? (In-app navigation only; not raft.build / docs site visits.)",
    requestedBy: JOURNEY_REVIEW,
    sources: APP_CLIENTS,
    properties: {
      route: { type: "enum", values: PAGE_VIEW_ROUTES },
      settings_tab: { type: "enum", values: [...SETTINGS_PAGE_TABS, ...NATIVE_SETTINGS_PAGE_TABS] },
    },
  },
  // Native app opens (artin, 2026-10-21, #proj-mobile:5a014ada). `foreground`
  // only after at least 30 minutes in the background, the session gap, so each
  // event starts a session and app switching adds nothing. The app version is
  // on every row already (batch `app_version`).
  app_opened: {
    question: "How often do people open the native app, fresh or back after a break, and from where (icon, notification, link)?",
    requestedBy: "artin (2026-10-21)",
    sources: NATIVE_CLIENTS,
    properties: {
      start: { type: "enum", values: ["cold", "foreground"], required: true },
      via: { type: "enum", values: ["launcher", "notification", "link", "other"] },
    },
  },
  // The app asked the system for its rating prompt (App Store / Google Play in-app
  // review), mobile 1.25 on. At most once per device. "Asked" only: neither store
  // tells the app whether the prompt appeared or whether the person rated, so the
  // outcome is read from the stores' rating counts. Not sent for accounts on an
  // internal server (they are never asked). The platform and app version are on
  // every row already. iOS and Android only: the HarmonyOS app has no rating prompt.
  // Mobile 1.33 on: `agent_reply_received` (a live agent reply arrived in the open
  // conversation while the person was not typing) and `distribution`, the store
  // that served the install (app_store / google_play); TestFlight, debug and
  // sideloaded installs are never asked, so they send nothing.
  app_rating_prompt_requested: {
    question: "How many people does the app ask for a store rating, and after which moment (a finished task's result, an approved card, an agent's reply)?",
    requestedBy: "Ginny/huxijin via Lagoon (2026-11-12, #proj-mobile:66f15a50; 1.33 additions #proj-seo:#1)",
    sources: ["ios", "android"],
    properties: {
      trigger: { type: "enum", values: ["task_result_viewed", "action_card_approved", "agent_reply_received"], required: true },
      distribution: { type: "enum", values: ["app_store", "google_play"] },
    },
  },
  // Where an Android install came from (Google Play Install Referrer), mobile 1.25
  // on. Read once at first launch, kept on the device, and sent once after the first
  // sign-in on that install, for an account that shares usage data; never re-read
  // or re-sent, and a first account that does not share ends the install's one
  // chance. `store`: google_play (Play answered), direct (no Play referrer, e.g. a
  // Hands install) or unknown. utm_* are the referrer's values under the rules of
  // account_created; Play reports an organic install as google-play / organic.
  // `fresh_install`: the first-install time equals the last-update time (false for
  // someone who upgraded into this version; Play keeps the referrer for 90 days,
  // so their utm_* are mostly absent). Never the raw referrer string, a click id
  // (gclid), an install or click time, or a device identifier. iOS has no
  // equivalent the app can read.
  // Raft Desktop too (Nova, 2026-11-22, #proj-analytics:#52): `raft_download` when
  // the installer that put the app there is Raft's download (a Mac dmg or a
  // Windows installer, read from its file name), else `unknown` (always on Linux,
  // which reads nothing: sent so that installs can be counted by `os`, which
  // Desktop always sends and Android never does: optional because an existing
  // event's contract is not tightened).
  // `referrer_domain`: the site before Raft's, as in account_created.
  // `reason` (macOS, Nova 2026-11-23; Windows, #proj-analytics:#65 2026-12-03):
  // why a Desktop install has no values (DESKTOP_INSTALL_SOURCE_REASONS:
  // `dmg_not_mounted` macOS, `installer_path_unreadable` Windows, then
  // `name_no_token`, `token_unknown`, `lookup_unanswered` on either).
  app_install_source_read: {
    question: "Where do Android installs come from: which site or campaign sent people to Google Play, and how many install outside it? For how many Raft Desktop installs on Windows can the download link be read back?",
    requestedBy: "cindyz via Nova and Lagoon (2026-11-13, user source work, #proj-mobile:16766892)",
    sources: ["android", "desktop"],
    properties: {
      store: { type: "enum", values: ["google_play", "direct", "raft_download", "unknown"], required: true },
      fresh_install: { type: "boolean", required: true },
      os: { type: "enum", values: ["windows", "macos", "linux"] },
      reason: { type: "enum", values: DESKTOP_INSTALL_SOURCE_REASONS },
      utm_source: CAMPAIGN_TOKEN,
      utm_medium: CAMPAIGN_TOKEN,
      utm_campaign: { type: "campaign_path" },
      referrer_domain: { type: "hostname" },
    },
  },
  // The native apps' device settings (APP_SETTINGS above), mobile 1.26 on. A
  // snapshot at most once per install per UTC day, after sign-in (or a return
  // to the app on a new day): per install, not per account, so another account
  // signed in the same day sends nothing new; the row belongs to the server and
  // account signed in when it is sent. A setting the platform does not show is
  // absent, not false (link_open_mode: iOS and Android; conversation_forward_gesture:
  // where the gesture exists; ios_native_nav and ios_native_nav_chosen: iPhone;
  // multi_shell_host: Android). `ios_native_nav_chosen`: the person set the
  // switch (false: it follows the server flag). Raft Desktop does not send it.
  app_settings_snapshot: {
    question: "Which display and behaviour settings do people keep in the native apps (message side, compact and collapsed messages, the Beta switches)? Decides the defaults and which Beta switches to promote or retire.",
    requestedBy: APP_SETTINGS_REQUESTED_BY,
    sources: NATIVE_CLIENTS,
    properties: {
      message_alignment: { type: "enum", values: APP_SETTING_MESSAGE_ALIGNMENTS, required: true },
      link_open_mode: { type: "enum", values: APP_SETTING_LINK_OPEN_MODES },
      compact_messages: { type: "boolean", required: true },
      long_message_collapse: { type: "boolean", required: true },
      new_message_menu: { type: "boolean", required: true },
      conversation_forward_gesture: { type: "boolean" },
      ios_native_nav: { type: "boolean" },
      ios_native_nav_chosen: { type: "boolean" },
      activity_task_status_badges: { type: "boolean", required: true },
      composer_enter_sends: { type: "boolean", required: true },
      multi_shell_host: { type: "boolean" },
      desktop_mode_large_screen: { type: "boolean", required: true },
      server_drawer: { type: "boolean", required: true },
      home_server_avatar: { type: "boolean", required: true },
    },
  },
  // A person changed one of those settings, once it is saved and only when the
  // value differs from the one before.
  app_setting_changed: {
    question: "Which native app settings do people change, from what to what, and from which settings page?",
    requestedBy: APP_SETTINGS_REQUESTED_BY,
    sources: NATIVE_CLIENTS,
    properties: {
      setting: { type: "enum", values: APP_SETTINGS, required: true },
      value: { type: "enum", values: APP_SETTING_VALUES, required: true },
      previous_value: { type: "enum", values: APP_SETTING_VALUES, required: true },
      surface: { type: "enum", values: APP_SETTING_SURFACES, required: true },
    },
  },
  agent_create_opened: {
    question: "From which entry points, outside the onboarding wizard, do people start creating an agent?",
    requestedBy: JOURNEY_REVIEW,
    sources: APP_CLIENTS,
    properties: { entry: { type: "enum", values: AGENT_CREATE_ENTRIES } },
  },
  send_prompt_opened: {
    question: "How often does a send-prompt link open its dialog, and which agent does it suggest?",
    requestedBy: "cindyz (2026-11-22, #wg-announcement:#40)",
    sources: WEB_CLIENTS,
    properties: { default_agent: { type: "enum", values: SEND_PROMPT_DEFAULT_AGENTS, required: true } },
  },
  send_prompt_closed: {
    question: "Do people send the prefilled prompt, do they edit it first, and do they keep the suggested agent?",
    requestedBy: "cindyz (2026-11-22, #wg-announcement:#40)",
    sources: WEB_CLIENTS,
    properties: {
      outcome: { type: "enum", values: SEND_PROMPT_OUTCOMES, required: true },
      edited: { type: "boolean", required: true },
      changed_agent: { type: "boolean", required: true },
    },
  },
  external_agent_setup_progress: {
    question: EXTERNAL_AGENT_SETUP_QUESTION,
    requestedBy: EXTERNAL_AGENT_SETUP_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      step: { type: "enum", values: EXTERNAL_AGENT_SETUP_STEPS, required: true },
      surface: { type: "enum", values: EXTERNAL_AGENT_SETUP_SURFACES, required: true },
      method: { type: "enum", values: EXTERNAL_AGENT_SETUP_METHODS, required: true },
    },
  },
  external_agent_setup_action: {
    question: EXTERNAL_AGENT_SETUP_QUESTION,
    requestedBy: EXTERNAL_AGENT_SETUP_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      action: { type: "enum", values: EXTERNAL_AGENT_SETUP_ACTIONS, required: true },
      surface: { type: "enum", values: EXTERNAL_AGENT_SETUP_SURFACES, required: true },
      /** The method shown when it happened; for `method_switched`, the one switched to. */
      method: { type: "enum", values: EXTERNAL_AGENT_SETUP_METHODS, required: true },
    },
  },
  external_agent_setup_closed: {
    question: EXTERNAL_AGENT_SETUP_QUESTION,
    requestedBy: EXTERNAL_AGENT_SETUP_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      result: { type: "enum", values: EXTERNAL_AGENT_SETUP_CLOSE_RESULTS, required: true },
      method: { type: "enum", values: EXTERNAL_AGENT_SETUP_METHODS, required: true },
    },
  },
  // Group by announcement/version across contexts. A dismissal is not proof of reading.
  // announcement_id identifies operator-created content, never a person.
  announcement_shown: {
    question: "Did recipients see each announcement version? (Decides whether to re-deliver.)",
    requestedBy: "cindyz; explicit action classification requested 2026-10-15; reviewed with John and Nova",
    sources: WEB_CLIENTS,
    properties: { announcement_id: { type: "string", maxLength: 36, required: true }, delivery_version: { type: "integer", required: true } },
  },
  announcement_interacted: {
    question: "Which announcement control did recipients use? (Distinguishes CTA conversion from dismissal.)",
    requestedBy: "cindyz; explicit action classification requested 2026-10-15; reviewed with John and Nova",
    sources: WEB_CLIENTS,
    properties: { announcement_id: { type: "string", maxLength: 36, required: true }, delivery_version: { type: "integer", required: true }, action: { type: "enum", values: ["primary", "secondary", "close", "outside", "escape", "next"], required: true }, has_cta: { type: "boolean", required: true } },
  },
  bulk_model_change_opened: {
    question: BULK_MODEL_CHANGE_QUESTION,
    requestedBy: BULK_MODEL_CHANGE_REVIEW,
    sources: WEB_CLIENTS,
    properties: {
      operation_id: BULK_MODEL_CHANGE_OPERATION,
      entry: { type: "enum", values: ["machine_panel", "partial_receipt"] },
      agent_count: { type: "integer" },
    },
  },
  bulk_model_change_closed: {
    question: BULK_MODEL_CHANGE_QUESTION,
    requestedBy: BULK_MODEL_CHANGE_REVIEW,
    sources: WEB_CLIENTS,
    properties: {
      operation_id: BULK_MODEL_CHANGE_OPERATION,
      step: { type: "enum", values: ["choose", "review"] },
    },
  },
  bulk_model_change_submitted: {
    question: BULK_MODEL_CHANGE_QUESTION,
    requestedBy: BULK_MODEL_CHANGE_REVIEW,
    sources: WEB_CLIENTS,
    properties: {
      operation_id: BULK_MODEL_CHANGE_OPERATION,
      change_count: { type: "integer" },
      restart_only_count: { type: "integer" },
      skip_count: { type: "integer" },
    },
  },
  bulk_model_change_finished: {
    question: BULK_MODEL_CHANGE_QUESTION,
    requestedBy: BULK_MODEL_CHANGE_REVIEW,
    sources: WEB_CLIENTS,
    properties: {
      operation_id: BULK_MODEL_CHANGE_OPERATION,
      outcome: { type: "enum", values: ["all_succeeded", "partial", "none_succeeded"] },
      succeeded_count: { type: "integer" },
      restart_pending_count: { type: "integer" },
      save_failed_count: { type: "integer" },
      unconfirmed_count: { type: "integer" },
      duration_ms: { type: "integer" },
    },
  },
  public_page_viewed: {
    question: PUBLIC_SERVER_VISIT_QUESTION,
    requestedBy: PUBLIC_SERVER_VISIT_REVIEW,
    sources: ["server"],
    properties: {
      visitor: { type: "enum", values: PUBLIC_SERVER_VISITORS },
      entry: { type: "enum", values: PUBLIC_SERVER_VISIT_ENTRIES },
      referrer_domain: { type: "hostname" },
      utm_source: CAMPAIGN_TOKEN,
      utm_medium: CAMPAIGN_TOKEN,
      utm_campaign: CAMPAIGN_TOKEN,
    },
  },
  public_page_channel_opened: {
    question: PUBLIC_SERVER_VISIT_QUESTION,
    requestedBy: PUBLIC_SERVER_VISIT_REVIEW,
    sources: ["server"],
    properties: {
      visitor: { type: "enum", values: PUBLIC_SERVER_VISITORS },
      channel_id: { type: "string", maxLength: 36 },
    },
  },
  // Same beacon, flag and cap as the two above. `channel_id` is the public
  // channel the thread hangs off, `thread_channel_id` the thread itself: both
  // are ids of public content, checked by the server before they are kept.
  public_page_thread_opened: {
    question: "Which threads on a public page do visitors open, and in which channels? (Counts, not people.)",
    requestedBy: "cindyz (2026-10-15, via Tenny); endpoint reviewed with Tenny",
    sources: ["server"],
    properties: {
      visitor: { type: "enum", values: PUBLIC_SERVER_VISITORS },
      channel_id: { type: "string", maxLength: 36 },
      thread_channel_id: { type: "string", maxLength: 36 },
    },
  },
  // Written by POST /api/public/servers/:slug/join-as-guest after a join, for
  // a joiner who shares usage data (publicVisitCounts.recordPublicServerJoin).
  // That route is removed (#wg-rbac:#47), so nothing writes this event now;
  // the event and its writer stay for the analytics owners to retire.
  // With cookie consent, product.public_visitors keeps the page's visitor id
  // under the same uuid for 395 days: the visit -> join link (cindyz / Tenny,
  // 2026-10-14). `has_visitor_id` says whether that visitor row was written
  // (never the id itself), so a reconciliation can tell "no consent" from "row
  // lost" (AndyLok / Tenny).
  public_page_server_joined: {
    question: "How many public-page visitors go on to join the server they visited?",
    requestedBy: "cindyz; design reviewed with Tenny (2026-10-14)",
    sources: ["server"],
    properties: { has_visitor_id: { type: "boolean" } },
  },
  nav_entry_selected: {
    question: "Which primary navigation entries do people use to reach each main surface, and how often, per platform? (Decides the mobile tab bar.)",
    requestedBy: "xxchan (2026-10-17)",
    sources: NAV_ENTRY_SOURCES,
    properties: {
      destination: { type: "enum", values: NAV_DESTINATIONS, required: true },
      surface: { type: "enum", values: NAV_SURFACES, required: true },
      was_active: { type: "boolean", required: true },
      /** Web only: browser tab vs installed PWA. */
      display_mode: PWA_INSTALL_PROPERTIES.display_mode,
    },
  },
  channel_tab_selected: {
    question: "Which of a conversation's Chat, Tasks and Files do people open, from where, and how often, per platform? (Decides the conversation header.)",
    requestedBy: ENTRY_LEVEL_REQUESTED_BY,
    sources: APP_CLIENTS,
    properties: {
      tab: { type: "enum", values: CHANNEL_TABS, required: true },
      surface: { type: "enum", values: CHANNEL_TAB_SURFACES, required: true },
      was_active: { type: "boolean", required: true },
      /** The header was folded (a phone's width, or buttons folded into ⋯); from release 1.30.0; older clients omit it. */
      compact: { type: "boolean" },
    },
  },
  conversation_header_action_selected: {
    question: "Which of a conversation or thread header's Search, details (its Settings or the name), an agent DM's Lounge and Call, a thread's items, and ⋯ do people use, from the header or from inside its ⋯, and does a folded header change that, per platform; and which entries of the channel announcement strip and a thread's followers popover? (Decides what the header keeps outside ⋯.)",
    requestedBy: "Nova (2026-11-17), entry-level tracking (xxchan, 2026-10-23, #proj-analytics:11ec2a34); threads, announcement strip and followers popover: Artea (2026-11-21, #proj-raft-ui:edecc8c7), Nova (#proj-analytics:3b53492f)",
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: CONVERSATION_HEADER_ACTIONS, required: true },
      surface: { type: "enum", values: CONVERSATION_HEADER_SURFACES, required: true },
      conversation: { type: "enum", values: CONVERSATION_HEADER_CONVERSATIONS, required: true },
      /** The header was folded: a phone's width, or some of its buttons folded into ⋯ (the web; in the native apps: the single-column phone layout). */
      compact: { type: "boolean", required: true },
    },
  },
  sidebar_action_selected: {
    question: "Which actions do people take from the sidebar's row menus, section heads, section menus and the empty-area menu, per platform? (Decides what those menus hold.)",
    requestedBy: "Artea (2026-11-21, #proj-raft-ui:edecc8c7); Nova (#proj-analytics:3b53492f)",
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: SIDEBAR_ACTIONS, required: true },
      surface: { type: "enum", values: SIDEBAR_ACTION_SURFACES, required: true },
      /** The row's kind, only for `row_menu` (an external channel is `channel`). */
      row: { type: "enum", values: SIDEBAR_ROW_KINDS },
    },
  },
  activity_action_selected: {
    question: "Which actions do people take on an Activity row, from its menu or a button on the row, per platform? (Decides what the row and its menu hold.)",
    requestedBy: "Artea (2026-11-21, #proj-raft-ui:edecc8c7); Nova (#proj-analytics:3b53492f)",
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: ACTIVITY_ACTIONS, required: true },
      surface: { type: "enum", values: ACTIVITY_ACTION_SURFACES, required: true },
    },
  },
  message_action_selected: {
    question: "Which actions do people take on a message, and from which surface (hover toolbar, right-click or long-press menu), per platform? (Decides what the toolbar and the menu hold.)",
    requestedBy: ENTRY_LEVEL_REQUESTED_BY,
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: MESSAGE_ACTIONS, required: true },
      surface: { type: "enum", values: MESSAGE_ACTION_SURFACES, required: true },
      /** The message is a reply inside a thread (not a top-level row). */
      in_thread: { type: "boolean" },
    },
  },
  // Written where the server refuses the action, once per user, server, gate
  // and UTC day (serverProductEvents.recordPaywallHit): the 30-day history
  // cut-off applies on every read. Paywalls the web stops before any request
  // (e.g. the agent-create seat precheck) only show up as paywall_shown.
  // An agent's refusal (an Artifacts write through the agent API) has no
  // person: no viewer_role, no analytics_id, once per server, gate, via and
  // day. The `upload_monthly_quota` usage numbers (xxchan, 2026-11-08,
  // #proj-workspace:#231 item 10; Till reviews the measurement contract):
  // the refused request and the server's month so far, from the quota's own
  // refusal (fileUploadQuotaService): a month nearly used up reads apart from
  // one large request refused with room left. docs/analytics/product-events.md
  // "The monthly file upload quota on the server".
  // The external channel gates (Nova, 2026-11-10, #wg-rbac:#60): the row is
  // counted for the server whose limit it is, and only when the person
  // stopped is a member of that server; `limit_side` says which side of the
  // channel that server was. Someone stopped by another server's limit
  // records nothing.
  paywall_hit: {
    question: PAYWALL_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      gate: { type: "enum", values: PAYWALL_GATES, required: true },
      /** Whom the refusal is attributed to: a user, or the server's agents (PAYWALL_HIT_ACTORS). */
      actor: { type: "enum", values: PAYWALL_HIT_ACTORS, required: true },
      viewer_role: { type: "enum", values: PAYWALL_VIEWER_ROLES },
      plan: { type: "enum", values: PAYWALL_PLANS, required: true },
      /** Which Artifacts write was refused (PAYWALL_HIT_VIAS); absent for attachments and the other gates. */
      via: { type: "enum", values: PAYWALL_HIT_VIAS },
      /** `upload_monthly_quota`: the bytes the refused request asked for (all of a publish's or an import's new files together). */
      requested_bytes: { type: "integer", min: 0 },
      /** `upload_monthly_quota`: the server's bytes counted as uploaded this UTC month when it refused (uploads still in flight not included). */
      month_used_bytes: { type: "integer", min: 0 },
      /** `external_channel_free_limit` / `external_channel_frozen`: the counted server was the channel's host or the connecting side (PAYWALL_LIMIT_SIDES); absent for the other gates. */
      limit_side: { type: "enum", values: PAYWALL_LIMIT_SIDES },
    },
  },
  /** Once per page session, paywall and surface. */
  paywall_shown: {
    question: PAYWALL_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      gate: { type: "enum", values: PAYWALL_GATES, required: true },
      viewer_role: { type: "enum", values: PAYWALL_VIEWER_ROLES, required: true },
      plan: { type: "enum", values: PAYWALL_PLANS, required: true },
      surface: { type: "enum", values: PAYWALL_SURFACES },
    },
  },
  /** `surface`: where the paywall (and so the upgrade dialog it opened) was met. */
  paywall_action: {
    question: PAYWALL_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      gate: { type: "enum", values: PAYWALL_GATES, required: true },
      viewer_role: { type: "enum", values: PAYWALL_VIEWER_ROLES, required: true },
      action: { type: "enum", values: ["upgrade", "view_billing", "message_owner", "dismiss"], required: true },
      surface: { type: "enum", values: PAYWALL_SURFACES },
    },
  },
  /**
   * Every time, not once a session: one event per limit an action ran into
   * (a selection can hit two). The web refuses these before any request, so
   * they no longer reach paywall_hit.
   */
  upload_limit_hit: {
    question: "Which upload limits do people run into, from which entry (a picked, dropped or pasted file, an attach button or Save as Artifact with the month used up), and does Raft answer with the upgrade dialog or a file left unattached? (Decides Free's limits and whether the dialog converts.)",
    requestedBy: "cindyz (2026-10-28, #proj-commercial:3097abc4)",
    sources: WEB_CLIENTS,
    properties: {
      limit: { type: "enum", values: UPLOAD_LIMITS, required: true },
      entry: { type: "enum", values: UPLOAD_LIMIT_ENTRIES, required: true },
      response: { type: "enum", values: ["upgrade_dialog", "kept_unattached"], required: true },
      viewer_role: { type: "enum", values: PAYWALL_VIEWER_ROLES, required: true },
      plan: { type: "enum", values: PAYWALL_PLANS, required: true },
      /** The files this limit refused in the one action; 0 for an attach button tapped with the month used up. */
      files: { type: "integer", required: true },
      /** The largest of them, coarse; absent with no file. */
      largest_size: { type: "enum", values: UPLOAD_SIZE_BANDS },
    },
  },
  /** A Stripe Checkout session was created (owner only). */
  billing_checkout_started: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: BILLING_CHECKOUT_PROPERTIES,
  },
  /** Stripe's checkout.session.completed webhook, once it is processed. */
  billing_checkout_completed: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: BILLING_CHECKOUT_PROPERTIES,
  },
  /** A prepaid (Alipay, paid once) Checkout session was created (owner only). */
  billing_prepaid_checkout_started: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: BILLING_PREPAID_CHECKOUT_PROPERTIES,
  },
  /**
   * A paid prepaid Checkout was recorded by the webhook. `result`: `granted`
   * (the Server has the time), or `refunded` (another paid source was already
   * on it, the amount did not match, or the Server was gone; refunded at once).
   */
  billing_prepaid_checkout_completed: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      ...BILLING_PREPAID_CHECKOUT_PROPERTIES,
      result: { type: "enum", values: ["granted", "refunded"], required: true },
    },
  },
  /** A Checkout adding seats to prepaid time mid-period was created (owner only). */
  billing_prepaid_seats_checkout_started: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: BILLING_PREPAID_SEATS_CHECKOUT_PROPERTIES,
  },
  /**
   * A paid seats Checkout was recorded by the webhook. `result`: `granted`
   * (the seats count now), or `refunded` (the prepaid time was gone or shorter
   * than priced, the amount did not match, or the Server was gone).
   */
  billing_prepaid_seats_checkout_completed: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      ...BILLING_PREPAID_SEATS_CHECKOUT_PROPERTIES,
      result: { type: "enum", values: ["granted", "refunded"], required: true },
    },
  },
  /**
   * A Pro server's seat count changed in Stripe (owner only). `result` is
   * Stripe's answer: `updated` took effect at once and is only ever fewer
   * seats. More seats is `pending_webhook` (charged; Raft's capacity follows
   * the webhook) or `pending_payment` (not paid yet, and may never be).
   * Counting them: docs/analytics/product-events.md.
   */
  billing_seats_updated: {
    question: BILLING_QUESTION,
    requestedBy: BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      entry: BILLING_ENTRY,
      previous_seat_quantity: { type: "integer", required: true },
      seat_quantity: { type: "integer", required: true },
      result: { type: "enum", values: ["updated", "pending_payment", "pending_webhook"], required: true },
    },
  },
  /**
   * An owner scheduled the Pro subscription to end with the period
   * (POST /billing/cancel, `cancel_at_period_end`): still Pro until then, and
   * Keep Pro withdraws it.
   */
  billing_cancellation_scheduled: {
    question: PLAN_BILLING_QUESTION,
    requestedBy: PLAN_BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: BILLING_CANCELLATION_PROPERTIES,
  },
  /**
   * A seat request withdrew a scheduled cancellation: Keep Pro, or a seat
   * change made while it was scheduled (that change is billing_seats_updated too).
   */
  billing_cancellation_withdrawn: {
    question: PLAN_BILLING_QUESTION,
    requestedBy: PLAN_BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: BILLING_CANCELLATION_PROPERTIES,
  },
  /** Stripe created a billing portal session (owner only); not what was done there. */
  billing_portal_opened: {
    question: PLAN_BILLING_QUESTION,
    requestedBy: PLAN_BILLING_REQUESTED_BY,
    sources: ["server"],
    properties: {
      entry: BILLING_ENTRY,
      from: { type: "enum", values: BILLING_PORTAL_FROM, required: true },
    },
  },
  /** A Plan & Billing dialog opened by the page's own button; not a paywall's dialog. */
  plan_billing_dialog_opened: {
    question: PLAN_BILLING_QUESTION,
    requestedBy: PLAN_BILLING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: PLAN_BILLING_DIALOG_PROPERTIES,
  },
  /**
   * That dialog closed, at most once per opening: `completed` (seats changed, the
   * cancellation confirmed, off to Stripe, an admin's message to an owner
   * sent) or `dismissed` (closed without, also after an error).
   */
  plan_billing_dialog_closed: {
    question: PLAN_BILLING_QUESTION,
    requestedBy: PLAN_BILLING_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      ...PLAN_BILLING_DIALOG_PROPERTIES,
      result: { type: "enum", values: ["completed", "dismissed"], required: true },
    },
  },
  activity_open: {
    question: "How often do people open Activity, and from which entry point?",
    requestedBy: "stdrc",
    sources: WEB_CLIENTS,
    // sidebar: the phone Home row (removed 2026-10-20). mobile_tab_bar: the
    // phone's Activity tab (2026-10-20 on).
    properties: { from: { type: "enum", values: ["rail", "sidebar", "mobile_tab_bar"] } },
  },
  // Native apps from 2026-10-23 (Lagoon): their Activity rows and read marks.
  activity_item_open: {
    question: "Which kinds of Activity items do people open?",
    requestedBy: "stdrc",
    sources: APP_CLIENTS,
    // artifact: an Artifact's Activity row (an object row, its objectKind;
    // web from 2026-10-27, Remy).
    properties: { item_kind: { type: "enum", values: ["channel", "dm", "thread", "mention_action", "artifact"] } },
  },
  activity_mark: {
    question: "Do people triage Activity items (mark read / done)?",
    requestedBy: "stdrc",
    sources: APP_CLIENTS,
    // `unread` and `read_all` (Mark all read) added 2026-10-23; `read` was
    // registered but never sent before then.
    properties: { action: { type: "enum", values: ["read", "unread", "read_all", "done"] } },
  },
  community_cn_qr_page_view: {
    question: "How many people reach the Chinese community QR page, and from which campaign source?",
    requestedBy: "iynewz",
    sources: WEB_CLIENTS,
    properties: { from: { type: "string", maxLength: 64 } },
  },
  pwa_install_eligible: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  pwa_install_cta_shown: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  pwa_install_cta_clicked: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  pwa_install_native_prompt_result: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  pwa_install_ios_instruction_dismissed: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  pwa_install_appinstalled: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  pwa_install_standalone_detected: { question: PWA_INSTALL_QUESTION, requestedBy: "stdrc", sources: WEB_CLIENTS, properties: PWA_INSTALL_PROPERTIES },
  upgrade_prompt_shown: {
    question: UPGRADE_PATH_QUESTION,
    requestedBy: UPGRADE_PATH_REVIEW,
    sources: WEB_CLIENTS,
    properties: { surface: { type: "enum", values: UPGRADE_PROMPT_SURFACES, required: true } },
  },
  upgrade_prompt_interacted: {
    question: UPGRADE_PATH_QUESTION,
    requestedBy: UPGRADE_PATH_REVIEW,
    sources: WEB_CLIENTS,
    properties: {
      surface: { type: "enum", values: UPGRADE_PROMPT_SURFACES, required: true },
      action: { type: "enum", values: ["upgrade", "not_now"], required: true },
    },
  },
  // Sent once the Stripe session exists, just before the browser leaves for it.
  checkout_started: {
    question: UPGRADE_PATH_QUESTION,
    requestedBy: UPGRADE_PATH_REVIEW,
    sources: WEB_CLIENTS,
    properties: {
      entry: { type: "enum", values: CHECKOUT_ENTRIES, required: true },
      billing_interval: { type: "enum", values: ["monthly", "annual"], required: true },
      seat_count: { type: "integer", required: true },
      has_promotion_code: { type: "boolean", required: true },
      /** Only with entry paywall_panel: what opened the upgrade dialog, when not a paywall (CHECKOUT_OPENED_FROM). */
      opened_from: { type: "enum", values: CHECKOUT_OPENED_FROM },
      /** The surface the paywall that opened the dialog was on (PAYWALL_SURFACES); absent otherwise and from older clients. */
      surface: CHECKOUT_SURFACE,
    },
  },
  // Once per viewer opening, when the Artifact has loaded (a viewer that can't
  // open one records nothing). Coming back is the same person's later events.
  artifact_opened: {
    question: "Where do people discover and open Artifacts (message cards, links, the Artifacts page, search, Activity), what kind, their own or others', and do they come back?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      source: { type: "enum", values: ARTIFACT_OPEN_SOURCES, required: true },
      kind: { type: "enum", values: ARTIFACT_EVENT_KINDS, required: true },
      /** The viewer is the author the card names (a pinned version's: its publisher). */
      is_author: { type: "boolean", required: true },
      surface: { type: "enum", values: ARTIFACT_VIEWER_SURFACES, required: true },
    },
  },
  artifact_viewer_action: {
    question: "Which Artifact viewer features do people use (versions, comments, follow, copy link, download, share, maximize, send)?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { action: { type: "enum", values: ARTIFACT_VIEWER_ACTIONS, required: true } },
  },
  // Once the server has the comment (a refused one records nothing). Edits are not comments.
  artifact_comment_posted: {
    question: "Do people give feedback on Artifacts, and where (the whole Artifact, a file, a place in the page, a passage), as replies, mentioning whom how often?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      anchor: { type: "enum", values: ARTIFACT_COMMENT_ANCHORS, required: true },
      is_reply: { type: "boolean", required: true },
      mention_count_bucket: { type: "enum", values: ARTIFACT_MENTION_COUNT_BUCKETS, required: true },
    },
  },
  // Once the message is sent.
  artifact_shared: {
    question: "Does sending Artifacts to conversations spread them: where to, with a note, and does it widen who can see them?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      target: { type: "enum", values: ARTIFACT_SHARE_TARGETS, required: true },
      with_note: { type: "boolean", required: true },
      widen: { type: "enum", values: ARTIFACT_SHARE_WIDEN, required: true },
    },
  },
  // A new Artifact was made from an attachment (not an attachment saved before).
  artifact_saved_from_attachment: {
    question: "Do people turn attachments into Artifacts (Save as Artifact)?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {},
  },
  // The web sends `web`; imports through the CLI are counted from the server's
  // import audit rows, not by client telemetry.
  artifact_imported: {
    question: "Is importing an Artifact from the old raft-artifacts.com used, and from where?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { via: { type: "enum", values: ["web", "cli"], required: true } },
  },
  // One per frame attempt (a retry is a new one), from asking for the frame
  // to the page loading or failing. Closing the viewer first records nothing.
  artifact_frame_loaded: {
    question: "Do framed Artifact pages (html, markdown, pdf) open fast and reliably?",
    requestedBy: ARTIFACTS_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      result: { type: "enum", values: ARTIFACT_FRAME_RESULTS, required: true },
      kind: { type: "enum", values: ARTIFACT_FRAMED_EVENT_KINDS, required: true },
      duration_bucket: { type: "enum", values: ARTIFACT_FRAME_DURATION_BUCKETS, required: true },
    },
  },
  // Temporary 1.30 exception (artin, 2026-11-25, #proj-mobile:388d92ed; raft-design #1427):
  // Open in browser on the mobile App's Artifact viewer until 1.31 replaces it with in-app
  // voice + commenting. Native clients record `shown` (when `web_bar` signals `hostOpenInBrowser=1`
  // or `native_bar` falls back after content unveils) and `clicked` under their own source.
  artifact_open_in_browser: {
    question: "How many mobile App Artifact viewers see and tap Open in browser during 1.30 before 1.31 replaces it?",
    requestedBy: "artin (2026-11-25, #proj-mobile:388d92ed)",
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: ARTIFACT_OPEN_IN_BROWSER_ACTIONS, required: true },
      surface: { type: "enum", values: ARTIFACT_OPEN_IN_BROWSER_SURFACES, required: true },
    },
  },
  // 1.31 phone Artifact talk-bar funnel (artin & Kirby, 2026-11-25, #proj-mobile:#377):
  // measures open -> tap talk bar -> comment sent conversion vs 1.30, split by platform
  // (iOS/Android App WebView reports under its native source; mobile browser stays web/mobile_web).
  artifact_phone_talk: {
    question: "On the 1.31 phone Artifact page, how many viewers who see the talk bar open the reply box and send a comment, from which surface, and how soon after opening?",
    requestedBy: "artin & Kirby (2026-11-25, #proj-mobile:#377)",
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: ARTIFACT_PHONE_TALK_ACTIONS, required: true },
      surface: { type: "enum", values: ARTIFACT_PHONE_TALK_SURFACES, required: true },
      /** Whole seconds from Artifact opening to comment send (recorded on `action: "sent"`, clamped 0..86400). */
      seconds_since_open: { type: "integer", min: 0, max: 86_400 },
    },
  },
  // 1.31 phone Artifact status line (artin & Kirby, 2026-11-25, #proj-mobile:#377):
  // tracks which status states viewers see and tap, with no content or Artifact id.
  artifact_phone_status: {
    question: "Which 1.31 phone Artifact status-line states appear to viewers, and which ones do they press?",
    requestedBy: "artin & Kirby (2026-11-25, #proj-mobile:#377)",
    sources: APP_CLIENTS,
    properties: {
      action: { type: "enum", values: ARTIFACT_PHONE_STATUS_ACTIONS, required: true },
      state: { type: "enum", values: ARTIFACT_PHONE_STATUS_STATES, required: true },
    },
  },
  // Raft Desktop's built-in browser (see WEB_PREVIEW_OPEN_VIA above). Sent by the web app inside Raft Desktop only,
  // once per person's act that opens a page in it (a tab restored on launch, or a tab the shell's list mirrors, is
  // not an open).
  web_preview_opened: {
    question: "How much is Raft Desktop's built-in browser used: how often does a page open in it, from which entry, and where?",
    requestedBy: "xxchan (2026-11-26)",
    sources: ["desktop"],
    properties: {
      via: { type: "enum", values: WEB_PREVIEW_OPEN_VIA, required: true },
      placement: { type: "enum", values: WEB_PREVIEW_PLACEMENTS, required: true },
    },
  },
  // A tab's menu item, the × or speaker on a tab, or the address row's Open in browser / Refresh / a typed address.
  // `open_in_browser` is the way out of the built-in browser to the system browser that the web app sees.
  web_preview_action: {
    question: "What do people do with Raft Desktop's built-in browser tabs, and how often do they take a page out to the system browser?",
    requestedBy: "xxchan (2026-11-26)",
    sources: ["desktop"],
    properties: {
      action: { type: "enum", values: WEB_PREVIEW_ACTIONS, required: true },
      surface: { type: "enum", values: WEB_PREVIEW_ACTION_SURFACES, required: true },
    },
  },
  // See DESKTOP_COMPUTER_MIGRATION_STEPS above. `step`: where the attempt
  // ended (the failed step; `verify` on success); absent when the journal
  // failed before any step ran. `attempt`: 1 for the first, capped at 20;
  // `duration_ms`: this attempt's own time, capped at an hour. `report_id`:
  // random per attempt report, also the event's uuid, so a report Desktop
  // delivers again (it is kept until a batch with it was accepted) is
  // deduplicated. `ended_at`: when the attempt ended (epoch ms, to the
  // minute): a report can be sent long after (the next launch), and the
  // event's own timestamp is when it was sent (ingest refuses one older than
  // 24 h).
  desktop_computer_migration_finished: {
    question: "Does Raft Desktop's move from its embedded Computer to the official raft-computer finish, and when it does not, at which step, with which error, behind which kind of proxy and on which platform?",
    requestedBy: "AndyLok (data owner; event design approved 2026-11-08)",
    sources: ["desktop"],
    properties: {
      operation_id: { type: "string", maxLength: 36, required: true },
      report_id: { type: "string", maxLength: 36, required: true },
      outcome: { type: "enum", values: DESKTOP_COMPUTER_MIGRATION_OUTCOMES, required: true },
      step: { type: "enum", values: DESKTOP_COMPUTER_MIGRATION_STEPS },
      error_code: { type: "enum", values: DESKTOP_COMPUTER_MIGRATION_ERROR_CODES, maxLength: DESKTOP_COMPUTER_MIGRATION_ERROR_CODE_MAX_LENGTH },
      proxy: { type: "enum", values: DESKTOP_COMPUTER_MIGRATION_PROXY_SOURCES, required: true },
      platform: { type: "enum", values: DESKTOP_COMPUTER_MIGRATION_PLATFORMS, required: true },
      desktop_version: { type: "version", required: true },
      computer_version: { type: "version" },
      attempt: { type: "integer", min: 1, max: DESKTOP_COMPUTER_MIGRATION_MAX_ATTEMPT, required: true },
      duration_ms: { type: "integer", min: 0, max: DESKTOP_COMPUTER_MIGRATION_MAX_DURATION_MS, required: true },
      ended_at: { type: "integer", min: 0, required: true },
    },
  },
  /** The dialog opened (it was mounted by one of its entries; a Free server's paywall in its place records paywall_* only). */
  agent_migration_dialog_opened: {
    question: AGENT_MIGRATION_DIALOG_QUESTION,
    requestedBy: AGENT_MIGRATION_DIALOG_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { entry: AGENT_MIGRATION_DIALOG_ENTRY },
  },
  /**
   * At most one per opening, by the dialog's own controls or its start; none
   * when its page goes away with it open. The targets are read at the close
   * (what the person saw when they decided): at opening, the machine list and
   * the cloud gate may still be loading.
   */
  agent_migration_dialog_closed: {
    question: AGENT_MIGRATION_DIALOG_QUESTION,
    requestedBy: AGENT_MIGRATION_DIALOG_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      entry: AGENT_MIGRATION_DIALOG_ENTRY,
      outcome: { type: "enum", values: AGENT_MIGRATION_DIALOG_OUTCOMES, required: true },
      step: { type: "enum", values: AGENT_MIGRATION_DIALOG_STEPS, required: true },
      /** Online computers it offered as targets (the source excluded), capped. */
      target_count: { type: "integer", min: 0, max: AGENT_MIGRATION_DIALOG_MAX_TARGET_COUNT, required: true },
      /** The cloud was offered as a target too. */
      cloud_offered: { type: "boolean", required: true },
    },
  },
  /** The cancel confirm opened (it is mounted by a move's Cancel, while the move can still be canceled). */
  agent_migration_cancel_dialog_opened: {
    question: AGENT_MIGRATION_CANCEL_DIALOG_QUESTION,
    requestedBy: AGENT_MIGRATION_CANCEL_AND_LOG_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { hosted: AGENT_MIGRATION_CANCEL_HOSTED },
  },
  /**
   * At most one per opening: when the cancel request was accepted or failed,
   * or when the person closed it without confirming. None when it goes away
   * on its own (the move can no longer be canceled, or the page went away).
   */
  agent_migration_cancel_dialog_closed: {
    question: AGENT_MIGRATION_CANCEL_DIALOG_QUESTION,
    requestedBy: AGENT_MIGRATION_CANCEL_AND_LOG_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      hosted: AGENT_MIGRATION_CANCEL_HOSTED,
      outcome: { type: "enum", values: AGENT_MIGRATION_CANCEL_DIALOG_OUTCOMES, required: true },
    },
  },
  /** A View migration log link was clicked (owners and admins). */
  agent_migration_log_opened: {
    question: AGENT_MIGRATION_LOG_QUESTION,
    requestedBy: AGENT_MIGRATION_CANCEL_AND_LOG_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: { entry: { type: "enum", values: AGENT_MIGRATION_LOG_ENTRIES, required: true } },
  },
  // Drafts (drafts_section_v0): the page listing every unsent message, beside
  // Saved. Viewed once per opening of the page, with how many drafts it
  // listed; an item opened when a row takes the person to its conversation,
  // with the kind of place. Never a conversation, a draft's text or its length.
  drafts_page_viewed: {
    question: "Do people open the Drafts page, and does it hold drafts when they do?",
    requestedBy: GATED_FEATURES_REQUESTED_BY,
    sources: APP_CLIENTS,
    properties: { drafts: { type: "enum", values: DRAFT_COUNT_BUCKETS, required: true } },
  },
  drafts_item_opened: {
    question: "Do people go back to a draft from the Drafts page, and to which kind of conversation?",
    requestedBy: GATED_FEATURES_REQUESTED_BY,
    sources: APP_CLIENTS,
    properties: { place: { type: "enum", values: DRAFT_PLACES, required: true } },
  },
  /**
   * One event for every feature in the feature map (cindyz, 2026-10-26,
   * #proj-analytics:4dc6995c): a new feature adds values here, not events.
   * Actions are generic (Tenny): `open` = the feature's surface opened;
   * `submit` = the person completed it, and each feature's file in the
   * dashboard says what that means. Pilot: invite people, where `submit` =
   * invites went out (email: the server accepted them, `count` of them; link:
   * the person copied the invite link).
   */
  feature_action: {
    question: "Which features do people start and finish, and from which entry point? (Feature map pilot: inviting people.)",
    requestedBy: "cindyz (2026-10-26, #proj-analytics:4dc6995c)",
    sources: WEB_CLIENTS,
    properties: {
      feature: { type: "enum", values: PRODUCT_FEATURES, required: true },
      action: { type: "enum", values: ["open", "submit"], required: true },
      surface: { type: "enum", values: ["sidebar", "server_menu", "settings", "members_page"] },
      variant: { type: "enum", values: ["email", "link"] },
      count: { type: "integer" },
    },
  },
  // The Computers page (COMPUTERS_LIST_* above). `computer_count`,
  // `online_count` and `own_count` count the server's whole list, before the
  // search and the filters.
  computers_list_viewed: {
    question: "Which view, grouping and sort do people have standing when they open the Computers page, by how many computers the server has? (Decides the page's defaults.)",
    requestedBy: COMPUTERS_LIST_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      variant: { type: "enum", values: COMPUTERS_LIST_VARIANTS, required: true },
      view: { type: "enum", values: COMPUTERS_LIST_VIEWS, required: true },
      group_by: { type: "enum", values: COMPUTERS_LIST_GROUP_BYS, required: true },
      sort_key: { type: "enum", values: COMPUTERS_LIST_SORT_KEYS, required: true },
      /** Absent when `sort_key` is `default`. */
      sort_direction: { type: "enum", values: COMPUTERS_LIST_SORT_DIRECTIONS },
      /** Only when `sort_key` is `remaining`: whose quota. */
      sort_runtime: { type: "enum", values: COMPUTERS_LIST_SORT_RUNTIMES },
      computer_count: { type: "integer", min: 0, max: COMPUTERS_LIST_MAX_COUNT, required: true },
      online_count: { type: "integer", min: 0, max: COMPUTERS_LIST_MAX_COUNT, required: true },
      /** This device and the viewer's own computers. */
      own_count: { type: "integer", min: 0, max: COMPUTERS_LIST_MAX_COUNT, required: true },
      // The search and the filters stand until another server, Clear all or a
      // reload, so a page opened again can show them with no change event.
      /** Status or Runtime stood at something other than its default. */
      filtered: { type: "boolean", required: true },
      /** The search held something. */
      searched: { type: "boolean", required: true },
    },
  },
  computers_list_control_changed: {
    question: "Which filters, grouping and sorts do people reach for on the Computers page, and from where (toolbar, the ⋯ menu, a column heading)? (Decides which controls the page keeps.)",
    requestedBy: COMPUTERS_LIST_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      control: { type: "enum", values: COMPUTERS_LIST_CONTROLS, required: true },
      /** What it was set to; absent for `search`, `runtime` and `clear_all`. A fold: its state after the click. */
      value: { type: "enum", values: COMPUTERS_LIST_CONTROL_VALUES },
      /** `runtime`: the one runtime toggled. `sort_key` = `remaining`: whose quota. */
      runtime: { type: "enum", values: COMPUTERS_LIST_RUNTIMES },
      /** `runtime` only: it was added to the filter (false: taken out). */
      runtime_selected: { type: "boolean" },
      surface: { type: "enum", values: COMPUTERS_LIST_CONTROL_SURFACES, required: true },
      variant: { type: "enum", values: COMPUTERS_LIST_VARIANTS, required: true },
      computer_count: { type: "integer", min: 0, max: COMPUTERS_LIST_MAX_COUNT, required: true },
    },
  },
  computers_list_computer_opened: {
    question: "Whose computers do people open from the Computers page, and did they need a filter or a search to get to them? When a search led there, which field did it find the computer by: name, host name or owner? (Decides the default order, what the filters are for, and whether one is missing.)",
    requestedBy: COMPUTERS_LIST_REQUESTED_BY,
    sources: WEB_CLIENTS,
    properties: {
      variant: { type: "enum", values: COMPUTERS_LIST_VARIANTS, required: true },
      view: { type: "enum", values: COMPUTERS_LIST_VIEWS, required: true },
      relation: { type: "enum", values: COMPUTERS_LIST_RELATIONS, required: true },
      status: { type: "enum", values: COMPUTERS_LIST_COMPUTER_STATUSES, required: true },
      /** Status or Runtime differs from its default. */
      filtered: { type: "boolean", required: true },
      searched: { type: "boolean", required: true },
      /** A sort other than the default (Mine first) is set. */
      sorted: { type: "boolean", required: true },
      grouped: { type: "boolean", required: true },
      /**
       * While the search holds something: which of this computer's fields hold
       * the search text (name, host name, owner's name). More than one can.
       * Absent with no search, and for this device's row while it is not one
       * of the server's computers. The answers only, never the text.
       */
      search_matched_name: { type: "boolean" },
      search_matched_hostname: { type: "boolean" },
      search_matched_owner: { type: "boolean" },
      /** Its place among the rows the list showed at that moment, from 1, top to bottom. */
      position: { type: "integer", min: 1, max: COMPUTERS_LIST_MAX_COUNT },
    },
  },
  // cindyz (2026-11-13, user source work, #proj-analytics:72b5e0e2): a signed-in person
  // clicked a link that downloads Raft Desktop or a mobile app, or opens its
  // store listing, from inside the web or desktop app. One event per click, at
  // the click: it says the link was followed, not that anything was installed.
  // A scan of the QR code is not a click and is not counted.
  app_download_clicked: {
    question: "How many people go from inside the app to get the desktop or mobile app, from where, and to which target?",
    requestedBy: "cindyz (2026-11-13, user source work, #proj-analytics:72b5e0e2)",
    sources: WEB_CLIENTS,
    properties: {
      target: { type: "enum", values: APP_DOWNLOAD_TARGETS, required: true },
      surface: { type: "enum", values: APP_DOWNLOAD_SURFACES, required: true },
      /** Desktop targets only: which installer. */
      desktop_build: { type: "enum", values: APP_DOWNLOAD_DESKTOP_BUILDS },
    },
  },
  // Nova (2026-11-15, #proj-analytics:e9009f38): GET /api/desktop-download
  // answered with the redirect to a Raft Desktop installer. A count of
  // REQUESTS, not of downloads and not of people: one row per request, no
  // dedupe (two clicks are two rows; a prefetcher or a crawler following the
  // link is a row too, see `likely_bot`), and whether the file was fetched or
  // installed is not known. Only that branch: nothing when `target` is missing
  // or unknown (the /download chooser), when there is no build or the feed
  // host failed (the fallback pages), for a HEAD probe, or for a link the Raft
  // app itself made (`from=app`, DESKTOP_DOWNLOAD_FROM_APP: in-app clicks are
  // app_download_clicked's, under the person's usage-data choice; this event
  // is the requests that did NOT start inside the app). In-app auto-update reads the Hands feed
  // itself and never calls this route, so updates are not counted. No
  // analytics_id, no server_id, no device; the IP is not kept.
  // `target`: the installer asked for, as the link's `target` parameter
  // spells it (DESKTOP_DOWNLOAD_TARGETS; `-`, where
  // app_download_clicked.desktop_build has `_`). `likely_bot`: a rough
  // judgment from the User-Agent, which is never kept or logged.
  // utm_source / utm_medium / utm_campaign / referrer_domain: where the
  // visitor came from, as the link carries it (`ref_domain` for the last),
  // sanitised by the same function as account_created's (the server's
  // parseSignupCampaign); a value that does not pass is left out. They are what
  // the link says, which anyone can write: an unauthenticated claim. Absent on
  // links without them (a download link someone shared, an old landing page).
  desktop_download_requested: {
    question: "Which sources (a campaign link, a referring site) lead to requests for a Raft Desktop installer, and for which OS build?",
    requestedBy: "Nova (2026-11-15, #proj-analytics:e9009f38; huxijin's landing change raft-landing #351; Tenny approved the event)",
    sources: ["server"],
    properties: {
      target: { type: "enum", values: DESKTOP_DOWNLOAD_TARGETS, required: true },
      likely_bot: { type: "boolean", required: true },
      utm_source: CAMPAIGN_TOKEN,
      utm_medium: CAMPAIGN_TOKEN,
      utm_campaign: { type: "campaign_path" },
      referrer_domain: { type: "hostname" },
    },
  },
  // Nova (2026-11-22): POST /auth/mobile/oauth/complete refused to create a
  // NEW account for a social profile (no account exists for it) because the
  // request did not accept the current terms. This is the dead end in Raft
  // Desktop: it sends no acceptance and has no terms step, so a new person
  // who picks "Continue with Google / GitHub / Apple" gets "sign up with
  // email and password first" and no account. A count of refused REQUESTS,
  // not of people: one row per refusal, no dedupe (the same person trying
  // three times is three rows, and whether they later signed up another way
  // is not known). Only that branch of that route: nothing when the profile
  // already has an account (a sign-in), in link mode, or for the web flow
  // (POST /auth/:provider/complete, where the refusal is the normal first
  // step before the web's terms screen). No analytics_id (no account exists),
  // no server_id, no device; no email, provider profile, handoff code or IP.
  // `platform`: the request's client, exactly as account_created records it
  // (X-Raft-Client-Platform; `unknown` without the header). `method`: the
  // provider. `reason`: which of the two answers was given
  // (SOCIAL_SIGNUP_REFUSED_REASONS).
  social_signup_refused: {
    question: "How often is a new person's social sign-up refused for want of terms acceptance (the Raft Desktop dead end), on which client and with which provider?",
    requestedBy: "Nova (2026-11-22), for the CTO: sets the priority of a terms step in Raft Desktop's social sign-up",
    sources: ["server"],
    properties: {
      platform: { type: "enum", values: [...CLIENT_PLATFORMS, "unknown"], required: true },
      method: { type: "enum", values: SOCIAL_SIGNUP_METHODS, required: true },
      reason: { type: "enum", values: SOCIAL_SIGNUP_REFUSED_REASONS, required: true },
    },
  },
  // Nova (2026-11-28, #raft-botiverse-user-analytics:#38): how far a
  // Computer's one-time attach approval got, so the drop between "copied the
  // connect command" (server_setup_action) and "a computer attached" can be
  // placed. One row per stage per `computer_attach` device-login grant (the
  // copied `raft-computer setup`, or Raft Desktop adding the machine it runs
  // on); each stage is a compare-and-swap or a single-use token, so it fires
  // at most once per grant. An Add Computer window's pairing approves the
  // same grant and is counted too (onboarding's command carries no pairing).
  // Not a legacy session attach, not computer_migrate.
  // `requested` is written when the Computer asks, before anyone signs in:
  // no person and no server on that row (a count, like
  // desktop_download_requested). `sign_in_completed` and `denied` carry the
  // person who approved or denied it; `sign_in_completed` and `attached`
  // carry the server they picked. `via`: the authorization's client name
  // (COMPUTER_CONNECT_VIA). `since_requested`: from the request to this
  // stage (COMPUTER_CONNECT_ELAPSED_BUCKETS); absent on `requested`.
  // An approval that was never used, or a request never approved, writes no
  // row: read it as the stage that did not follow.
  // Nova (2026-12-08, #raft-botiverse-user-analytics:#38): `request_viewed`,
  // describe showed the pending request to a signed-in person (the confirm
  // screen), once per grant; it carries that person, no server (none picked
  // yet). With device_login_page_viewed it splits requested →
  // sign_in_completed into: never reached the page, reached it but never got
  // to the request (wrong or no code), saw it and did not confirm.
  computer_connect_progress: {
    question: "Between copying the connect command and a computer attaching, where do people stop: does the Computer ever ask, does the person approve it, does it then attach; on the CLI or in Raft Desktop, and how long does each step take?",
    requestedBy: "Nova (2026-11-28, #raft-botiverse-user-analytics:#38, after the connect-step drop-off report #35)",
    sources: ["server"],
    properties: {
      stage: { type: "enum", values: COMPUTER_CONNECT_STAGES, required: true },
      via: { type: "enum", values: COMPUTER_CONNECT_VIA, required: true },
      since_requested: { type: "enum", values: COMPUTER_CONNECT_ELAPSED_BUCKETS },
    },
  },
  // Nova (2026-12-08, #raft-botiverse-user-analytics:#38): the device login
  // page (/login/device) opened, once per mount, so a computer_connect_progress
  // `requested` that never gets to `request_viewed` can be told apart: the
  // page was never opened, or it was and no request was shown. The page shows
  // only signed in, and a signed-out tab has no server to send to, so every
  // row is a signed-in person; `signed_in`: they were already signed in when
  // the tab opened the page (false: it opened signed out and they signed in
  // first). `entry`: `code` (type the code) or `loopback` (`?request=`).
  // Never the code, the request id or anything the request describes.
  device_login_page_viewed: {
    question: "Of the people a Computer or the CLI sends to the device login page, how many reach it, already signed in or after signing in, and by a typed code or a loopback link?",
    requestedBy: "Nova (2026-12-08, #raft-botiverse-user-analytics:#38)",
    sources: WEB_CLIENTS,
    properties: {
      signed_in: { type: "boolean", required: true },
      entry: { type: "enum", values: DEVICE_LOGIN_PAGE_ENTRIES, required: true },
    },
  },
} as const satisfies Record<string, ProductEventSpec>;

type Registry = typeof PRODUCT_EVENT_REGISTRY;

export type ProductEventName = keyof Registry;

type PropertyValue<S> =
  S extends { type: "enum"; values: readonly (infer V)[] } ? V
    : S extends { type: "boolean" } ? boolean
      : S extends { type: "integer" } ? number
        : string;

type PropertiesFromSpec<P extends Readonly<Record<string, ProductEventPropertySpec>>> = {
  -readonly [K in keyof P as P[K] extends { required: true } ? K : never]-?: PropertyValue<P[K]>;
} & {
  -readonly [K in keyof P as P[K] extends { required: true } ? never : K]?: PropertyValue<P[K]>;
};
export type ProductEventProperties<E extends ProductEventName> = PropertiesFromSpec<Registry[E]["properties"]>;

export type ProductEventRejection =
  | "unregistered_event"
  | "source_not_allowed"
  | "unknown_property"
  | "invalid_property_value"
  | "missing_property";

export type ProductEventValidation =
  | { ok: true; event: ProductEventName }
  | { ok: false; reason: ProductEventRejection; property?: string };

export function isProductEventName(name: string): name is ProductEventName {
  return Object.prototype.hasOwnProperty.call(PRODUCT_EVENT_REGISTRY, name);
}

function isValidPropertyValue(spec: ProductEventPropertySpec, value: unknown): boolean {
  switch (spec.type) {
    case "enum":
      return typeof value === "string" && spec.values.includes(value) && (spec.maxLength === undefined || value.length <= spec.maxLength);
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isSafeInteger(value)
        && (spec.min === undefined || (value as number) >= spec.min)
        && (spec.max === undefined || (value as number) <= spec.max);
    case "version":
      return typeof value === "string" && PRODUCT_EVENT_VERSION.test(value);
    case "string":
      return typeof value === "string" && value.length <= spec.maxLength && PRODUCT_EVENT_STRING_TOKEN.test(value);
    case "hostname":
      return typeof value === "string" && PRODUCT_EVENT_HOSTNAME.test(value) && !IPV4_ADDRESS.test(value);
    case "campaign_path":
      return typeof value === "string" && PRODUCT_EVENT_CAMPAIGN_PATH.test(value);
  }
}

/**
 * Checks an incoming event against the registry. Missing properties are allowed
 * unless explicitly required; unknown ones and values outside the declared type are not.
 */
export function validateProductEvent(
  name: string,
  properties: Readonly<Record<string, unknown>>,
  source: ProductEventSource,
): ProductEventValidation {
  if (!isProductEventName(name)) return { ok: false, reason: "unregistered_event" };
  const spec: ProductEventSpec = PRODUCT_EVENT_REGISTRY[name];
  if (!spec.sources.includes(source)) return { ok: false, reason: "source_not_allowed" };
  for (const [property, propertySpec] of Object.entries(spec.properties)) {
    if (propertySpec.required && (!Object.prototype.hasOwnProperty.call(properties, property) || properties[property] === undefined)) {
      return { ok: false, reason: "missing_property", property };
    }
  }
  for (const [property, value] of Object.entries(properties)) {
    if (value === undefined) continue;
    const propertySpec = Object.prototype.hasOwnProperty.call(spec.properties, property)
      ? spec.properties[property]
      : undefined;
    if (!propertySpec) return { ok: false, reason: "unknown_property", property };
    if (!isValidPropertyValue(propertySpec, value)) {
      return { ok: false, reason: "invalid_property_value", property };
    }
  }
  return { ok: true, event: name };
}
