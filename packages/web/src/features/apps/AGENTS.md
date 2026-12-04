# features/apps

The server's Apps (OAuth Apps and MCP Apps), on the Apps page (`/apps`).
Settings › Applications, which showed them again with a link-preview row,
was removed (#wg-apps-ux:#32): its links open the Apps page (a guest's,
Settings › App authorizations), the native host shell's embedded settings
too. Settings imports from here; nothing
here imports `SettingsPanel` or another panel. What this folder still imports
from outside it, until each piece finds its home:

- App parts still in `components/settings/`, moving here later (the list
  below).
- Shared modules that are not App parts and stay where they are:
  `secondFactorStepUp` (any sensitive action's step-up), `LinkPreviewConsents`
  (an installed App's link-preview switch; every App's are in Settings ›
  App authorizations), `SettingsSegmentedControls` (the
  `ConnectedAppsTab` type) and `features/settings/shared/renderSelectItems`.
  The two feature folders import each other's shared helpers, never each
  other's panels.

- `IntegrationsSection.tsx`: the entry. The server's Apps in two scopes,
  Yours and Discover, as one component; the Apps page renders it with
  `variant="page"` (`components/apps/AppsPage.tsx`). The default
  `variant="settings"` (the same lists and cards; Add in the section header,
  no Discover count) was Settings › Applications'; no route renders it since
  that tab went (#wg-apps-ux:#32), only tests do, until it is retired. The
  page has no link-preview row either: each person's link previews are in
  Settings › App authorizations, which its toolbar links to for every
  member. Members have no
  Discover (R15): their page is Yours alone, read-only, with no scope switch,
  and a link's `?tab=discover` shows them Yours. The scope is local
  state; a link may name it with `?tab=` (`appsScope.ts`: `yours`,
  `discover`, and the old `installed`, `myapps`, `marketplace`), and the
  links below and `?permission_updates=1` open Yours. `?tab=` is used once
  (`useAppsScopeLink.ts`): applied, then removed from the address in one
  replace with the other parameters kept, so a later address change (a
  profile opening adds `?profile=`) never puts the page back on the link's
  scope. Beside `?app_bot=` it leaves in the write that puts the App's
  address in the link's place (`useAppDetailAddress` drops the link's
  origin parameters), not its own.
- Yours (`yoursApps.ts`, `YoursAppsList.tsx`): every App this Server has,
  once each: today's installed Raft Apps, the connected services, then the
  Raft Apps built here that aren't installed (the old Developer list's
  rest), those that need someone first (`compareAppViews`), otherwise that
  order. `buildYoursApps` maps each to an `AppView` and keeps the record
  today's rows and dialogs take; an App built here gets its review state from
  the merged flags of today's list (the clients row alone doesn't carry the
  permission and text flags). An App built here names its maker on its card
  ("Built in-house · by") when `serverStore.members` has them
  (`appMakerNames`; no request of its own), and says "Built in-house" alone when
  they left. The toolbar has the search and one filter,
  where the App came from (`AppsFilters.origin`); Category is
  Discover's. No scope names an App type (no Type filter) or has a Sort. Apps are cards only, `AppCard` (no grid/list switch, no
  stored view preference; the old rows are gone). A card opens what the row opened: an installed Raft
  App's detail (everyone), a connected service's details (App managers, and
  members while MCP App accounts are on: McpAppDetail, below) and the editor
  of an App built here and not installed (App managers only; for anyone else
  the card is not a button). A card has no Edit or Remove: the installed
  detail has the editor on its tabs (an App built here, below), Remove
  (another Server's App) and the App's homepage. A card's Review of an App
  built here whose agent text waits opens its detail on App info.
  Pictures: the `screens.apps.yours.*` visual cases
  (`visual-testing/AppsYoursCases.tsx`).
- Discover (`DiscoverAppsList.tsx`, `discoverListings.ts`): pages of
  `GET /integrations/marketplace/listings` (Category and search are the
  server's, its own order, Load more by cursor), each listing as `AppCard`
  in `variant="discover"` (`listingView`): Add, or Added; no state. R41
  (`useDiscoverDetail.ts`): a card opens the App's details, for everyone. A
  Raft App opens its Marketplace detail (`MarketplaceListingDetail.tsx`,
  added or not: its publisher's text review and its Danger zone are there),
  with Add at the head's top-right for App managers while it isn't added. A
  connected service this Server has opens its details (McpAppDetail) for App
  managers, as its Yours card; one not added (or any for someone who can't
  open them) opens what Raft's listing says (`DiscoverServiceDetail.tsx`, R40:
  description, who makes it, Information; no Tools, the listing has none
  before a sign-in; no Try it, the listing has no examples). The card's
  own Add adds without the details: a connected service is made from the
  listing at once (its details open on Accounts, where its account is
  picked; from its listing's details, in their place); a Raft App opens its install confirmation
  (`MarketplaceInstallConfirm.tsx`: the permissions installing approves,
  "Also add @bot to …", who can use it (`InstallAgentAccessChoice.tsx`, a
  RadioGroup preselected from the App's `agentAccessDefault`, sent as
  `agentAccess`), its agent text with the consent flag on, then Add),
  the same set and the same install as the details' Add. Whether a Raft
  App's listing is open as its details or as that confirmation is one state
  (`listingDialog`, `{ kind: "detail" | "confirm", listing }`), so a later
  open (a link's `?marketplace_app=`) is always its details. One connected
  service is added at a time: its card's Add (and its details' Add) says
  Adding… and takes no press, and every other Add, Recommended's too, is
  disabled meanwhile. A failure shows where its Add was pressed (raft-design
  Feedback, errors by scope): under the card's text (raft-ui `SaveStatus`,
  until the next Add) or in the details' banner (only that dialog's own
  Add's error, gone when it closes), never in the page's banner.
  The details open in the same container Yours opens
  (`connected-apps/ConnectedAppDetail.tsx`, whose `actions` slot holds Add):
  see "The details container" below. Pictures: the
  `screens.apps.discover.*` visual cases (`visual-testing/AppsDiscoverCases.tsx`).
- The details container (`connected-apps/ConnectedAppDetail.tsx`, App detail
  v6, raft-design Panel, navigation.md "Opening an item", responsive.md):
  every App's details (installed, Marketplace, a connected service's
  listing) are one component. On the Apps page (`variant="page"`, which
  provides `appDetailHost.ts`'s context) they are a column of MainLayout's
  row beside the list, as the Tasks page's task is (rowPlan
  `APPS_PAGE_APP`, `withAppsPageAppColumn`; the column publishes
  rowPlanStore `appsPageOpen` and ChannelSideArea plans it, portaled into
  `RowColumnSlotContext`): the detail column's remembered width
  (`useColumnWidth("detail")`, 400 by default, shared with the profile and
  the task), its left seam a `ColumnResizeHandle` (down to 160, the content
  kept at 320, clipped and faded at its edge), its head the App's icon
  (`ConnectedAppLogo size="header"`) and name with the row's
  `RowExpandAction` and Close. The list is the row's conversation: its
  content kept at 360 and clipped under it, a 160px strip while the details
  are expanded, and its head has the row's Expand too. Escape restores an
  expanded row first (rowPlanStore's), then is the side panels'
  (`useSidePanelEscape`: only with focus inside, a search with text, then
  close). Where the row is under 720px (the list's 360 plus the details'
  360), or on a phone, the details cover the list instead
  (`useAppDetailPlacement`, `data-placement="cover"`): the list stays
  mounted (scroll, filters) but inert, the head has Back and no Expand or
  ×. Content lays itself out by the panel's own width (container queries),
  with the page's insets (`--surface-inset`, `--page-top`). It is not
  modal: opening it (or another App in it) moves focus into it (keyed on
  the App's id, `appKey`), unless something in it took focus (the Bot row
  from `?app_bot=`); closing it by Close, Back or Escape gives focus back to
  what opened it, else to the App's card (`data-app-key`), else the list.
  The open App's card shows selected (`AppCard selected`: `info-soft`,
  `aria-current`). Without a host (the `settings` variant, one scrolling
  column with no row to share) the same details are the centred dialog,
  with Close in its footer. `footerActions` (an App built here: Save on a
  tab that edits it) end the content; `notice` sits under the head, outside
  the scrolling content (the panel's raft-ui PanelNotice,
  the dialog's Banner: raft-design Banner, under a panel's head); `tabs` are
  raft-ui Tabs around the row (in the panel raft-ui's `ConversationPanelTabs`,
  as an agent's profile tabs) and the content, the selected tab's
  `TabsPanel` (its tab's `aria-controls`). Pictures: the `screens.apps.detail.*` visual cases
  (`visual-testing/AppDetailCases.tsx`, in the real row layout,
  `visual-testing/AppsRowHarness.tsx`; `.expand` presses Expand, `.narrow`
  is a row under 720px, `.phone` is the page) and
  `screens.apps.discover.detail.expand`.
- The open App is one value and an address (`useOpenAppDetail.ts`,
  `useAppDetailAddress.ts`): `openDetail` is an installed App, a Raft App's
  listing (its details or its install confirmation) or a connected
  service's listing, or a connected service this Server has (an MCP App, on
  one of its tabs), so one panel at a time on any scope. On the Apps page
  opening one pushes its address (`?installed_app=<app id>`,
  `?marketplace_app=<listing id or client id>`, `?mcp_app=<app id>` with
  `&app_tab=sharing` for the tab after Overview (an old `accounts` opens Overview), written in place so
  a tab is never a Back step; not `?tab=`, the page's scope; a connected service's
  listing has no address, Raft can't read one listing back, so its entry
  alone is pushed and a reload drops it); another App opened while one is
  open takes the entry's place. Back (the browser's, a phone's system Back)
  closes it; Forward, a reload and a link open what the address names
  (`useAppDetailFromAddress`; an MCP App once `GET /mcp/apps` is read, for a
  viewer who may open it); Close is Back where the page pushed the
  entry, else the address without it in place; a close that goes on
  elsewhere at once (a bot's profile) leaves the address in place first. A
  link to an App this Server doesn't have opens nothing, says nothing and
  leaves the address. The install confirmation is a decision dialog with no
  address. Settings uses a link once, then the link leaves the address.
- The installed App's detail (App detail v6, in `IntegrationsSection`'s
  dialogs, in the container above): its head (the name, the App's
  `whenToUse` as its tagline, who makes it, its homepage), what waits on an
  admin first (an update to approve, its agent text included:
  `InstalledAppNotifications presentation="review"`, nothing while nothing
  waits, owners and admins only; D17: one warning banner,
  `AppUpdatePending.tsx`, whose sentence names only the kinds of change the
  update has (`appUpdateReview.ts`: more login scopes, more server data, new
  agent text, a new card-button address; dropped ones take effect without an
  approval and aren't named), and Review opens "Review {app}'s update"
  (`AppUpdateReviewDialog.tsx`): a section per kind that changed, scopes and
  groups as rows marked Newly requested or Dropped (a group named as the
  Privacy card names it, `privacyGroupLineId`) with the unchanged ones
  folded under one secondary row, the agent text field by field as agents read it
  (`appPromptTextFieldsAsRead`, raft-shared) with the changed words marked
  (`lib/wordDiff.ts`), the address allowed before struck over the new one;
  Not now, or Approve update, the same grant as before, whose refusal stays
  in the dialog; tests: `tests/appPermissionUpdateReview.behavior.test.tsx`,
  `tests/wordDiff.test.ts`); then setup on the App's site as one warning banner,
  `AppSetupPanel presentation="banner"`, only while setup is pending, the
  publisher's words and who can finish it on lines of their own), its intro
  (`apps.detail.intro`) and beside it, once the panel is wide, "Try it"
  (`InstalledAppExamples`: the App's own example requests, up to 3, one row
  each; nothing when it gave none), then "What it does in
  Raft" as the page's body (`connected-apps/ConnectedAppInRaftSection.tsx`):
  one row per thing the App adds, in two groups by who decides. "For the
  whole server": the Bot row (`ConnectedAppBotRow`: "Posts as @handle" and
  "{app}'s own account in Raft", never "bot" in the copy (raft-design
  terminology.md, App as a sender; zh 账户,
  `tests/appDetailTerminology.i18n.test.ts`), Add or
  Remove for admins, and Don't add beside Add while no one decided
  (`pending`; it records `revoke`, so the Marketplace stops offering the
  bot); members read what it is, not whether it was added; the handle of a
  bot in the Server opens its profile and is named so), the
  Card buttons row (`InstalledAppCardButtons`, `frame="row"`: a switch, never
  the action endpoint; a changed endpoint is approved in Approve update while
  one waits there, otherwise the row is off and its switch allows it again) and
  Agent tools. "Only for you": the viewer's own link previews
  (`LinkPreviewAppSwitch`, a switch on their answer; shown only once they were
  asked about the App, as no endpoint says whether an App has link previews).
  Under the group, a line to Settings › App authorizations, where all the
  viewer's link previews are; the switch is the same as that page's
  (`components/settings/useLinkPreviewSwitch.ts`).
  Then "Who can use it" (`InstalledAppAgentAccess.tsx`, #proj-apps:#102, the
  record's `agentAccess`; [which agents an installation reaches](../../../../../docs/raft-app/README.md#which-agents-an-installation-reaches)).
  It keeps no agent list (#wg-apps-ux:#20, Kirby's design), so its length
  doesn't grow with the agents. First the agents' sign-in requests that wait
  for the viewer (`useAgentAccessRequests.ts`, GET /integrations/overview's
  pending rows, read again after Approve / Deny or a range change but not
  after a switch: off drops that agent's requests, which the server
  withdrew), as their rows with Approve request / Deny request, up to three,
  then "N more waiting", which opens the dialog; one the viewer can't answer
  is only in the dialog. Then one card: another Server's App's range, "Available to"
  (`AgentAccessScopeRow.tsx`, a SegmentedControl All agents / Selected agents
  for `manageIntegrations`, no sentence of its own; read-only for anyone
  else), or for an App built here the server vouch in its place
  (`AgentAccessVouchRow.tsx`, one sentence; what the vouch means beyond the
  agents is in its confirmation); either change asks first
  (`AgentAccessChangeConfirm.tsx`: the preview's agents by name, towards
  Selected agents orange, towards All agents and the vouch on pink, focus on
  Cancel; a 409 shows the fresh lists). Attached under it (raft-ui ListRow
  `attached`, a group named by the card's title) the summary
  (`AgentAccessSummary.tsx`, built by `agentAccessSummaryModel.ts` from the
  same list the dialog draws, so a switch flipped there updates it behind
  it), which says what the option means: All agents (an App built here with
  the vouch on), "30 agents, new ones too." and "Turned off for 3: …";
  Selected agents (or no vouch), the faces (raft-ui AvatarGroup,
  `FaceStack`) and names of the agents that are on, "Atlas, Bugen and 4
  more. New agents start off.", or that none is; anyone but an owner or
  admin, "2 of your 3 agents can use it." and the same names about theirs.
  Names are the locale's list (`formatNameList`) up to three, else two and
  "and N more". Its "Choose agents" (no ellipsis: a label never ends with
  one) opens the list (`AgentAccessDialog.tsx`, raft-ui Dialog `md`, a sheet
  on a phone, "Choose agents for {app}"): how many are on (owners and
  admins), the search from nine agents (the MCP account picker's threshold),
  one row per agent (`AgentAccessAgentRow.tsx`, rows from
  `agentAccessRows.ts`, the requests first), and for anyone else how many
  others an owner or admin decides. Switches apply at once, so it has no
  footer: × closes it (as Settings' link previews), and focus goes back to
  Choose agents, whatever opened it. The switch
  (`PUT /integrations/agents/:agentId/apps/:clientId`) acts at once and off
  offers Undo (a toast, drawn over the dialog and reachable while it is
  open: a pointer, or F6 to the toasts), and shows as flipped until its own
  refresh lands (an earlier refresh, another switch's, doesn't flash it
  back); its error shows in the dialog while it is open. Who turned one off
  from `agentAccess.turnedOff` (a name for owners and admins while that
  person is a member, "an admin" for the agent's creator, else no name).
  Which switches the viewer may flip is the server's
  `agentAccess.switchableAgentIds` (the switch route's own rule), never
  worked out here: owners and admins (`manageExternalAuth`) see every agent,
  one not in it disabled; anyone else only the agents in it, an admin's off
  disabled with its request unanswerable. The summary and the button show
  while the viewer has a row to show (`list.rows`); with none, neither, and
  the dialog closes if it was open. No agents in the server: "No agents in
  {server} yet." in the card. An App added for selected agents opens here
  with the list's dialog open (`agentListReveal.ts`, marked by the install
  confirmation's Add, taken once the access is read, so a detail with no
  row to show uses it up). Tests:
  `tests/installedAppAgentAccess.behavior.test.tsx`,
  `tests/agentAccessSummaryModel.test.ts`;
  `tests/appsDiscover.behavior.test.tsx` adds for selected agents; pictures:
  `screens.apps.detail.agents.{many,many.phone,dialog,dialog.phone,pending}`
  and the `screens.apps.detail.access.*` states (their dialog)),
  "Privacy and permissions" (`InstalledAppPrivacy.tsx`, in place of the old
  login access and App permissions sections): "What it can see in Raft"
  for admins, from the installation Approve update reads (`onState`, the
  latest read only: `InstalledAppNotifications` drops a late answer): one
  line per approved login scope and data group (`appPrivacyLines.ts`, maps
  typed from `RaftOAuthScope` and `AppNotificationGroup`: name and avatar,
  which server, agents' names and avatars; `openid` has no line; a name
  this build doesn't know keeps a line of its own), the scopes and groups
  an update waiting adds, marked; Messages and Files: "Can't see", or, while
  the App's account is added or offered (`sender`), only in the channels
  it is invited to and the DMs sent to it; and "What it
  keeps itself" for everyone, the App's `dataAccessSummary` or that it said
  nothing, and a link to its privacy policy when it declared one. Then "Basic
  information" (developer, website, privacy policy, support, category,
  updated; privacy policy and support are links, shown only when the App
  declared them) and "Remove from {server}" (`AppRemoveSection.tsx`; the
  same `DELETE .../install`). Its confirmation (`AppRemoveDialog.tsx`) lists
  only what applies (`appRemoveLines.ts`, which names the server code each
  line follows): cards only while their buttons answer here, `@handle` only
  while its account is added, agent text only with a When to use. An MCP App
  added from Raft's list says Remove the same way at the end of its
  Overview (`McpAppDangerZone`, `mcpAppRemoveLines`); one connected by URL
  keeps Delete and its confirmation. Privacy policy, support and the examples are
  the App's profile fields ([Raft Apps](../../../../../docs/raft-app/README.md#profile-privacy-policy-support-and-example-requests)),
  edited in the App editor's profile section (`AppProfileFields.tsx`; its
  draft, checks and what a save sends in `appProfileDraft.ts`: the shared
  rules checked as typed, the message under the field to change, and only the
  fields that changed sent).
  An App built here and installed here, opened by someone who can change it
  (`manageIntegrations`, as the old Edit; D22, `ownAppTabs.ts`): an info
  notice under the head (who made it, by name while a member, "you" for
  its maker, else no name, and that the tabs after Overview are theirs and the
  admins'; no "last changed" line, as no read says who changed what), then
  raft-ui Tabs (`OwnAppTabsList.tsx`, underline, one row that scrolls sideways
  on a phone): Overview is the detail above, unchanged; App info, Login &
  permissions, Cards & links and Sharing are the App editor's sections in
  the panel, split by topic (App info: the editor's Profile, its heading
  left to the tab and its status shown; Login &
  permissions: Login with Raft and the client secret, Installation setup,
  App permissions with the App's account and the server vouch, Webhook;
  Cards & links: Card buttons and the link-preview version note, or a line
  that it registered none; Sharing: Distribution, then the Danger zone's
  Request offline and Delete). The editor's form state and save are
  `IntegrationsSection`'s, filled from the App's record when a tab after
  Overview first opens (Overview reads nothing more), its Save in the
  footer on App info and Login & permissions (one PATCH for the whole form, as
  the dialog's), and the tab stays after a save; Delete closes the detail.
  The detail shows the App as the list now has it, so a save shows at once.
  Members see the detail alone. The editor dialog stays for a new App and
  for an App built here and not installed here. Tests:
  `tests/appDetailV6.behavior.test.tsx` (D22 tests), pictures:
  `screens.apps.detail.own.{tabs,access,access.phone,cards,cards.none,sharing,settings}`.
  The installed detail (Overview) shows no agent prompt text: that is shown
  only while adding the App, in an update's review and in the editor's
  Profile (an App built here's App info tab). Its content is keyed by the
  App, so another App opened in the panel starts afresh. Tests:
  `tests/appDetailV6.behavior.test.tsx` (the row column, its resize and
  remembered width, Expand, Escape, the cover under 720px and on a phone,
  the address with Back and Forward, links, focus, switching Apps),
  `tests/appsDiscover.behavior.test.tsx` (one panel across kinds and
  scopes), `tests/appPrivacyLines.test.ts`,
  `tests/appDetailV6.behavior.test.tsx`'s profile tests (privacy policy,
  support and Try it, hidden when the App has none, members alike) and
  `tests/appDetailProfile.behavior.test.tsx` (the editor's profile fields).
- An MCP App's details (`McpAppDetail.tsx`, #wg-apps-ux:#21, Kirby's
  design): the same container as every other App (above: the panel with
  Expand and Close, the cover under 720px and on a phone, the dialog without
  a host), the head its icon, name, when to use it, who
  makes it and its homepage (with Edit at its end for App managers, on
  Overview), and three tabs (`mcpAppTabs.ts`, `McpAppTabsList.tsx`, raft-ui
  Tabs as D22's; no fourth). Overview, nothing the head already says: its
  description first, as body text with no heading (no "Intro"; shown at
  every size, as a maximised panel or a phone hides the list's card; not
  when it is the head's when-to-use line again), then "MCP server" (`McpAppServerFacts`: the address, sign-in,
  status, its tools and Refresh), "Who can use it" (`InstalledAppAgentAccess`
  with an MCP App's `routes`: the server vouch at the card's head as an App
  built here, the summary and Choose agents, each agent's switch
  `PUT /mcp/agents/:agentId/assignments/:appId`; no sign-in requests; its
  line (`usageLine`) says its agents use its accounts, the team account or a
  member's own they were given, not a Raft App's "signs in as itself"; the
  switches a viewer may flip are the App view's
  `agentAccess.switchableAgentIds`, which the server works out with the
  assignment route's own rule, agentAppAccessActingAs), under it what waits on someone
  (`McpAppAgentsAttention`: no connection selected, waiting for a connection),
  Basic information (Category alone, `headShowsMaker`: the head says who
  makes it and links its website), then Remove (added from Raft's list) or Delete
  (connected by its URL), `McpAppDangerZone`'s rules. App managers have Edit
  at the head's end on Overview: the Overview becomes the editor's Profile and,
  for an App connected by its URL, its address and header names, saved in
  one PATCH from the footer (Cancel puts the drafts back; a when to use
  over its limit can't be saved); focus goes to the name, then back to Edit
  after Cancel or a save. D22 keeps an App built here's profile on its App
  info tab, an MCP App has no tab for it. The old Agents section's counts
  (following the default, pinned, off) are gone on purpose: the Accounts
  tab's rows say which agents use each account.
  Accounts: `McpAppConnectionsSection` (Connect account, Members can connect
  their own account), a member's `McpAppMemberAccounts`. Its accounts
  (#proj-apps:#121, Kirby's mock v2; the server's kinds stay `shared` and
  `personal`) are the team's (the admins') and members' own, "Team account",
  "Bob's account", "Your account" under each name, three columns (Account ·
  Agents · actions, `McpAccountRow`), no Type column. The default team account
  has a Default badge (raft-ui `Badge appearance="outline"`), and a team
  account's ⋯ starts with Make default / Remove default (a personal one never
  has it; on a team account whose sign-in ran out Make default stays, disabled,
  with "Sign in again first" as its second line and `aria-describedby`, while
  Remove default is always allowed), which asks first
  (`McpDefaultChangeDialog`, a ConfirmDialog: the agents that change account,
  `mcpDefaultFollowers` over
  `GET /mcp/apps/:id/account-agents`, as the member list's rows without their
  status lights; Make default primary, Remove default warning with Keep
  default), then `PUT /mcp/apps/:id/default` (`connectionId`, null for none).
  Connect account asks "Whose account is this?", Mine or The team's (admins
  only; values `personal` / `shared`); a team one's All agents starts on only
  while there is no default, and turned on over one an info Banner above
  Connect says it replaces it and how many agents move. Edit only picks agents
  (no All agents switch; it sends `agentIds` alone, so the default stays), and
  says so on the default. Sharing (App
  managers): Distribution, where the vouch's line says it is set on
  Overview and Go to Overview goes there, onto its switch
  (`ServerVouchMovedRow` with its own words) and publishing is not offered
  yet. Members (R15, while MCP App accounts are on) have Overview without
  Edit, Who can use it or Remove, and Accounts; a link to a tab they don't
  have shows Overview and the address says so, and with MCP App accounts
  off their `?mcp_app=` link leaves the address. The view, its background status check and the
  drafts are `useMcpAppView.ts`; the page's opening, address, tabs, Discover's
  Add and the new-App form are `useMcpAppDetails.tsx`. Only the new-App form
  (Add App ▸ Add a Custom MCP App, `McpAppEditor`: Profile and MCP server) stays a dialog; the App
  it adds opens here, on Overview, whose Accounts come first (v6; no Accounts tab). zh says 账号
  (帳號) for its accounts with the service, from its Overview's Accounts to Remove's
  lines; the App's own account in Raft stays 账户 (帳戶). The admins' account is
  "Team account" / 团队账号 wherever it is named (Overview's Accounts, an agent's
  Apps tab and account drawer, the Connect card, Remove's lines, Who can use
  it's line, Settings › App authorizations), never "shared account"
  (`tests/appDetailTerminology.i18n.test.ts`). Tests:
  `tests/mcpAppDetail.behavior.test.tsx`, `tests/mcpAppAutoCheck.behavior.test.tsx`,
  `tests/mcpAppAccounts.behavior.test.tsx` (the accounts, the default, Connect and Edit);
  pictures: `screens.apps.detail.mcp.{overview,accounts,accounts.dark,accounts.phone,accounts.make-default,accounts.remove-default,accounts.make-default-expired,sharing,member,phone,dark,edit,url}`
  and `components.mcp-connect-account.team-replaces-default`.
- `useInstalledAppBot.ts`: adding or removing an installed App's bot (the
  installed detail's Bot row and remove confirmation).
  `useAppBotLink.ts`: the bot add link an App sends
  (`/s/<slug>/apps?app_bot=<client_id>`, #proj-apps:#35). It opens that
  installed App's detail on its Bot row, and the App's own address takes
  the link's place in one replace (`?tab=` with it). For a client_id that
  isn't installed here, known or not, it shows one notice and the link
  leaves the address. `?installed_app=<app id>` (an App bot's profile
  naming its App, `features/agent/useManagedAppDetailLink.ts`,
  `installedAppDetailSearch`, also the permission-update notification's
  route) is the installed App's address (above): the App's row id, which
  the agent profile's `managedByApp.clientId` carries, never the
  client_id; when nothing matches, nothing opens and no notice shows (that
  would tell a crafted link whether a private App exists).
  `useMarketplaceBotHint.tsx`: the Marketplace's hint for an installed App's
  undecided (`pending`) bot (#proj-apps:#35 layer 2), in its listing's
  Posts as row (Discover's cards have no slot for it; the installed detail
  has the Bot row): the same add for owners and admins, who can add it
  for members. Matched by the App's id (`listing.app.id`); the listing's own
  id is opaque.
- Discover's "Recommended for {server}" (`components/apps/AppsRecommendedSection.tsx`):
  the App ids in `components/apps/appsRecommendations.ts` (Stamp only, by
  client ID `stamp` and `official`, never by name), shown at the top of
  the page's Discover (so never to a member), with no search or filter on,
  while the Marketplace lists one for this Server and it isn't installed, as
  the same `AppCard` as the list, with no line saying why (R26): the card
  opens its details, its Add the install confirmation. While it shows, the
  list under it has its own "All apps" heading (`AppsSectionHeading`, an
  `h3` under the page title's `h2`). A Server where a person uninstalled the
  App is not recommended it again: the record's `uninstalledHereAt` (when a
  person on this Server last uninstalled the App, or null; kept after a
  reinstall, so it is read together with `installedAt`) drops it from the
  section, and the Marketplace still lists it. Add
  a recommendation there.
- `useOwnServerCardButtons.ts`: the App editor's Card buttons section for an
  App made on this Server (RFC 076 §17): reads
  `GET /integrations/clients/:id/action-endpoint` while the editor is open,
  allows the endpoint in force (`PUT .../own-server-actions`, the URL exactly
  as shown; a 409 for a changed one reads it again) and revokes it
  (`DELETE`). `connected-apps/ConnectedAppCardButtonsSection.tsx` draws it.
  The server now has them on by default there, so Allow switches them on and
  Revoke off; the same answer's `card_buttons` is the newer view, which also
  covers allowing an installed App on another Server
  ([app link previews](../../../../../docs/development/app-link-previews.md#card-buttons-of-an-app-raft-did-not-review-rfc-076-17)).
  An allowed endpoint the App then changed (`endpoint_changed`) is approved
  only in the installed detail's Approve update, its 4th kind
  (its review dialog's Buttons on cards section, sent as `expected_action_endpoint`),
  always: there is no Allow again anywhere (#wg-apps-ux:#35). The server
  refuses an allow of it (409 `OWN_SERVER_ACTIONS_APPROVE_UPDATE_REQUIRED`),
  so Card buttons, in the installed row and in the App editor alike, points to
  Approve update and keeps only withdrawing (the row's switch stays on; the
  editor shows Withdraw), without waiting for the list's
  `permissionApprovalRequired`; an allow whose 409 re-reads `endpoint_changed`
  closes its dialog (`useOwnServerCardButtons`, `gone`). An approve that
  re-allowed it reads Card buttons again, and an allow or withdraw there
  reads Approve update again, in place (`reloadToken`, `IntegrationsSection`'s
  `installedReads`). Turning buttons on the first time and withdrawing stay on
  Card buttons. 409 `OWN_SERVER_ACTIONS_PERSON_APPROVAL_REQUIRED` (an agent's
  allow of an endpoint other than the one allowed last, #wg-apps-ux:#36) never
  reaches the web: only agents get it, and a person's allow is what it asks for.
- `AppServerVouchSwitch.tsx`: in the App editor's Distribution section, for a
  server_local App and a viewer with `manageExternalAuth`: once the App has
  its details (an installation here), one line and Open details
  (`ServerVouchMovedRow`, also an MCP App's Sharing tab), as the
  vouch is set there beside the agents (#proj-apps:#102); before that, the
  server vouch switch ("All agents on this server can use it"), sent at once to
  `PUT /integrations/clients/:id/server-vouch` (turning it on asks the
  approver's second step) and read from the row's `serverVouched`
  ([Raft Apps](../../../../../docs/raft-app/README.md)). Its
  `ServerVouchSwitch` is the switch for any endpoint; an MCP App's vouch is
  set on its details' Who can use it (`PUT /mcp/apps/:id/server-vouch`, the
  App view's `serverVouched`;
  [MCP connectors](../../../../../docs/development/managed-mcp-connectors.md)).
- `appView.ts`: the App view model of the Apps redesign: one shape
  (`AppView`, and `AppDetailView` for the detail) for a Raft App, a connected
  service (an MCP App) and a Discover listing, mapped by pure functions from
  the records below. Yours' and Discover's cards use it; the dialogs
  still go through `connected-apps/connectedAppMapping.ts`. Its rules differ from that file on
  purpose: a connected service is never `official` (Raft's listing is
  `listedByRaft`), and no field names an App type to people (`kind` is for
  behaviour only). States are ids (`normal`, `updateNeedsApproval`,
  `signInExpired`, `cannotConnect`); the last two wait for the server's
  `status.defaultConnectionStatus`. Every state but `normal` is produced for
  App managers only (`context.canManage`), whatever the record carries. Tests: `tests/appView.test.ts`.
- `AppCard.tsx`: the redesign's card (`AppCard`, `AppCardSkeleton`), drawn
  from an `AppView`, used by Yours and Discover. The whole card opens the detail
  through a cover button named after the App, and its one button (a state's
  step in `variant="yours"`, Add in `variant="discover"`) sits above the
  cover; a button whose callback the caller leaves out is not drawn (a
  member's view), and without `onOpen` the card is not a button at all. A state says its words in place of the source line, with
  the attention dot on the logo (`AppCardAttentionDot`, the one place its
  look is decided). The card is its own container: under 360px of card the
  button takes its own line. It never names an App type, shows an address,
  or says reviewed. `appCardSource.ts` builds the source line's parts.
  Tests: `tests/appCard.behavior.test.tsx` (DOM); pictures:
  the `components.apps.app-card.*` visual cases
  (`visual-testing/AppCardCases.tsx`).
- `connected-apps/`: the parts several App surfaces share. Record and view
  types (`oauthClientRecords.ts`, `connectedAppTypes.ts`), pure helpers
  (`connectedAppStatus.ts`, `connectedAppCatalog.ts`, `connectedAppMapping.ts`,
  `getDomainFromUrl.ts`), and one presentational
  component per file (badges, editor sections, the scope list and picker,
  the details container and its host).
- Still elsewhere, moving here later: the page and list code in
  `components/apps/`, `components/settings/mcpApps/`, and in
  `components/settings/` the `ConnectedApp*` files, `DeclaredScopeToggle.tsx`,
  `AppNotificationsControls.tsx`, `AppPromptTextPanels.tsx`,
  `AppWhenToUseField.tsx`,
  and `connectedAppsErrorSurface.ts`.
- Stores and APIs: `IntegrationsSection` reads `serverStore` and
  `profileStore`, loads `GET /integrations/clients`, `/integrations/marketplace`
  and `/mcp/apps`, and makes the App edits under
  `/integrations/clients/:id` and `/integrations/marketplace/:id/install`.
  `connected-apps/` keeps no state and calls no API: its records mirror those
  responses.
- Tests live in `packages/web/tests/` (`appView`, `appCard`, `appsYours` (the scope names, Yours' list and filter; `.behavior` for the page), `appsDiscover.behavior` (Discover's cards, details and Add), `connectedApps*`, `mcpApp*` (`mcpAppDetail.behavior`: an MCP App's details), `appsRecommended`,
  `settingsSubBatch{D,E,F,G}.i18n`, `agentDirectoryPermission`). Run named files
  with `pnpm --filter @botiverse/raft-web test:dom <files>`.
