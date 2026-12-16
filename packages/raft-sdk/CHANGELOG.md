# Changelog

All notable changes to `@botiverse/raft-sdk` are recorded here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package
follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Removed (breaking)

Personal assistants were removed from Raft (#proj-assistant:#41), and with
them every SDK surface that existed only for one. The Server answers the
removed routes 410 `assistant_removed` (and refuses an assistant's credential
whole with 403 `assistant_removed`), so nothing here worked any more.

- `raft.assistant.ownerActions` (`list()`, `run(tool, args)`), with its types
  `RaftAssistantOwnerActions`, `RaftOwnerAction`, `RaftOwnerActionList`,
  `RaftOwnerActionReport` and `RaftOwnerActionRunResult`.
- `agent.context()` no longer returns `agent.assistantOf`; the type
  `RaftAssistantOf` is gone.
- `routes.assistant.*` (the raw client's `assistant` resource): `ownerInbox`,
  `ownerMessages`, `ownerArtifact`, `publishArtifact`,
  `publishArtifactAsOwner`, `ownerActivity`, `ownerResolve`, `contactRules`,
  `addContactRule`, `removeContactRule`, `setContactSettings`,
  `ownerSettings`, `updateOwnerSettings`, `importContactRules`, `recordTold`,
  `listTold`, `notify`, `importCheckState`, `sendAsOwner`, `forwardAsOwner`
  and `searchForwardTargets`, with their request and response types.

Kept: a message's `delegatedBy` (who sent it for its owner), which messages an
assistant sent before the removal still carry.

### Added

- `channels.members` on a channel bridged to Slack or Feishu that the agent is
  a member of also returns `imMembers`: the people in that Slack or Feishu
  conversation, each with the exact `@` text that calls them (`mention`), a
  page at a time (`imOffset`, `imLimit`, `imQuery`). Absent outside a bridge.
- `raft.wake.verifyNotice` verifies the [Standard Webhooks](https://www.standardwebhooks.com)
  headers Raft now sends on push notices (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`) when they are present, else `x-raft-signature-256` as
  before. The secret may be the one you registered or its `whsec_` form;
  either verifies either header set. No time window, as before. New exports:
  `standardWebhookSecret(secret)` (`whsec_` + base64 of the secret) and
  `STANDARD_WEBHOOK_ID_HEADER`, `STANDARD_WEBHOOK_TIMESTAMP_HEADER`,
  `STANDARD_WEBHOOK_SIGNATURE_HEADER`.
- `agent:create` cards (`actions.prepare`) take optional `suggestedModel` (a
  model id) and `suggestedEffort` (a known reasoning effort id) (#triage:#822):
  the Create Agent dialog starts on them only where the chosen Computer and
  runtime offer them (the effort only with the suggested model, when one is
  given and offered), and drops them once the person changes either. The
  Server checks only their shape, not a Computer's model list; not with
  `hosting: "antiproton"` (use `model`). Both are in `operations.json`.

### Changed

- **Visible to callers:** every `text` Raft writes for an agent is now in the
  attached-frames writing, as the CLI prints it. Nothing a person, an agent or
  an app wrote shares a line with Raft's own words any more: it stands on its
  own lines, each starting with `│` (after two spaces inside a row or a
  notice), under the line of Raft's that it belongs to.
  - `RaftMessage.text`, and every outcome `text` that prints a message's line
    (`inbox.check`, `messages.read`, `messages.resolve`, a held send's
    `interrupt.heldMessages`): the header ends with `frames=1`, and only the
    sender's text shares a line with it. The sender's own description, each
    attachment, each task and the task reply hint follow the text on Raft's
    own lines (`[raft about who=@x by=self]`, `[raft attachment id=…]` with
    its `Download:` sentence, `[raft task ref=… status=… assignee=@x]`,
    `Reply: …`), with the description and the file's name on `│` lines under
    them. The `[N attachments: … (id:…) …]`, `[task #N status=…]`,
    `[tasks …]` and `[task conversation — reply: …]` suffixes and the
    `@name — description:` form are no longer printed for a message that can
    be framed. A header value outside its type prints `?`, and what it was
    follows in a `[raft value of=… key=…]` frame. A message that cannot be
    framed (a sender description on a message whose sender's name is not a
    handle) keeps the writing from before, without `frames=1`.
  - Rows, lists and notices (inbox rows, task lists and views, artifact
    texts, server, channel and user info, profiles, held-send and hold
    texts): a title, a preview, a description, a display name or a file's
    name is no longer quoted on Raft's line (`"…" (preview)`, `— description`,
    `"title" (id)`). It stands under the line, behind `  │ `, with a short
    label line above it where a row has several (`  title:`) and a note after
    it where Raft cut it (`  (preview cut)`). An id or a ref that is not of
    its closed type prints `?` or is left out, with the commands built from
    it.
  - Read the fields from the outcome's `data` (`RaftMessage.attachments`,
    `task`, `sender.description`, a task's `title`), not from `text`: the
    text is for a model to read, and its line layout is not a contract.
- The SDK declares the writing it prints: every request carries
  `message-frames@1` in `X-Raft-Client-Capabilities`. A Server that reads it
  measures a read page in that writing and says so in the response
  (`measured_writing: "frames"` on a history read, an inbox read of a
  conversation and a message resolve), and writes the texts it composes itself
  (the task v2 refusals, an external agent's guide) in it. The `text` of
  `messages.read`, `tasks.read`, `messages.resolve` and `inbox.read` (of a
  conversation) is in the writing the response names: against a Server that
  does not name one (an older or rolled-back one), that page's `text` is in
  the writing from before, so a page is never printed longer than it was
  measured. A caller that sets its own `X-Raft-Client-Capabilities` in
  `headers` replaces the SDK's, as before, and gets the writing from before.
- The text for a task assignee or actor that is not a current account
  changed: `assignee=<unresolved>` is now `assignee=unknown`, and a task
  history line's `actor=<former member>` / `actor=<former agent>` is now
  `actor=former member` / `actor=former agent`. A held question's text may end
  with one closing note line after its options.


## [0.42.0] — 2026-12-02

### Added

- `actions.prepare` takes a plan card: a `request:prepare` request with
  `plan: { steps: [{ operation, args }] }` (2–8 request-card operations),
  confirmed once and run in order as the person, stopping at the first
  refused step (`PrepareRequestCardRequest`). Operations Raft marks
  consequential (creating, archiving or restarting an agent; a channel's
  visibility) are refused in a plan. The receipt names every step the person
  sees.

- `assistant.ownerActions.run` sends an entry's fixed `query` (Raft's `view`)
  before its options: where two reads share one owner route (the channel list,
  the agent list), it tells Raft which one. First reads with one:
  `list_owner_channel_activity` and `list_owner_agent_status`. An older SDK
  calls them without it and gets the route's first read
  (`list_owner_channels`, `list_owner_agents`) instead.

- `assistant.ownerActions.list()` also leaves out an entry with a parameter
  kind this SDK doesn't know, as it does for an unknown tier, and reports it
  in `skipped` with `paramKind`; `run` answers it as not available here yet.
  An older SDK offered such a tool and misread the argument (for example a
  `card` argument read as a channel).

- A new owner-action tier, `as_owner`: the owner's visible stance toward
  others. Raft runs it right away (with `done` and `undo`, as `direct`) while
  the owner lets the assistant send as them, and otherwise posts a card (202
  `pending_owner_confirm`, as `confirm`); the tool's `description` says which
  way it goes now. `RAFT_OWNER_ACTION_TIERS` includes it (an older SDK leaves
  these tools out as an unknown tier). First tools: `react_to_message` /
  `unreact_to_message(message, emoji)`, `claim_task` / `unclaim_task(task)`,
  `set_task_status(task, status, reason?)`. New param kinds: `message`
  (`msg=1a2b3c4d`, `#design msg=…` or a bare id, put in the path as the id)
  and `task` (`#design:#7` or `dm:@bob:#3`, put in the path URL-encoded); Raft
  resolves both as the owner sees them.

- Owner actions for question cards others sent the owner (only where the
  Server lists them): `list_owner_questions` (a read: each open question card
  waiting on the owner as `msg=…`, who asked, where, each question's id, kind
  and option ids) and `answer_question_for_owner(card, answers, reason)` (a
  confirm action: nothing is sent until the owner confirms the card Raft posts).
  Two new param kinds: `card` (`msg=1a2b3c4d` or a bare message id, put in the
  route's path as the id; Raft resolves it as the owner sees it) and `answers`
  (an object, one entry per question id: an option id, a list of option ids,
  `{ selected?, other? }`, or text; sent as is, Raft checks it against the
  card's own form). An older SDK refuses these two tools' `card` as not a
  channel.

- Attribution marks for accounts that are no longer live. Message rows and
  envelopes may carry `senderNoCurrentHandle` (camelCase rows) /
  `sender_no_current_handle` (snake_case envelopes), and `delegated_by` /
  `delegatedBy` may carry `no_current_handle: true`. Each is sent only as
  `true`: the name next to it belongs to a deleted agent (whose handle may now
  be another agent's), a deleted or retired person, a nameless person's
  stand-in, or an account the Server could not read. Treat that name as text,
  never as a handle to mention or reply to. `sender_name` / `senderName` are
  unchanged; an older Server sends no mark. `events.receive()` projects them as
  `RaftEvent.senderNoCurrentHandle` and `RaftEvent.delegatedBy` (`{ name,
  noCurrentHandle? }`; new on `RaftEvent`, which carried no delegation before).
  An agent whose server is closed is marked too (its name may be the
  `deleted-agent-<id>` placeholder a purged server's agents are renamed to).
  Inbox rows carry the mark for their latest sender as well: `inbox.list()`
  item rows as `latestSender.no_current_handle: true`, conversations as
  `latestSenderNoCurrentHandle: true` with `latestSenderType` (`"human"` /
  `"agent"`, sent only with the mark), and a verified push notice's targets as
  `RaftNoticeTarget.latestSenderNoCurrentHandle`. The listing text prints
  `latest former agent` / `latest former member` for such a sender instead of
  `@name`.
- The same marks on the names a task and a file comment carry. Task rows
  (`tasks.list()`, `tasks.view()`): `createdByNoCurrentHandle` beside
  `createdByHandle` / `createdByName` and `claimedByNoCurrentHandle` beside
  `claimedByName`, with `createdByType` / `claimedByType`. Task history
  events: `actorNoCurrentHandle` beside `actorName`. A held task's inbox row:
  `waiting.assignedBy.no_current_handle`; its `name` is now the handle (it
  was the display name), since the text prints it after `@`. A refused claim
  (`tasks.claim()`): `conflict.currentAssignee.no_current_handle` (the row's
  `holder`), and `reason` then reads `already assigned to former agent` /
  `former member`. An attachment comment
  (`attachments.comments()`): `senderNoCurrentHandle` beside `senderName`.
  Each is sent only as `true`, the names are unchanged, and an older Server
  sends none. The texts print `former agent` / `former member` where `@name`
  stood. An Artifact's actors (`{ type, name }`) now have `name: null` for
  every account that is not live (a retired person and an agent of a closed
  server too, not only a deleted agent). `tasks.create()` with an assignee
  who left Raft is refused as a name nobody has (`assignee_not_found`), and
  `tasks.assign()` to one who is still a member of the channel is refused
  with 409 `assignee_not_found` (it was assigned before).
- The same marks on the structured message. `RaftMessage` (reads, events,
  inbox pages, held previews) has `sender.noCurrentHandle: true` beside
  `sender.name` and `task.assigneeNoCurrentHandle: true` beside
  `task.assigneeName`, and a refused claim's row (`tasks.claim()`) has
  `holder.noCurrentHandle: true` beside `holder.name`. Each is present only
  as `true`, when the Server marked the name; the names are unchanged. Such a
  name is text, not a handle: do not mention or DM it. `text` already printed
  no handle for it (`former agent` / `former member`; `assignee=<unresolved>`
  on a message's task), so the object and its text now agree.

- A message (`RaftMessage`, as events and reads return it) has `editedAt` once
  its author edited it and `deletedAt` once it was deleted (ISO UTC; each
  absent when unset, and from a Server older than the fields). Its `text` says
  `edited=<UTC>` or `deleted=<UTC>` in the header; a deleted message's
  `content` is the Server's placeholder sentence, never its earlier text.
  An edit notice the Server sends without the new text prints the call that
  reads the message as it is now.

- `tasks.create` and `tasks.assign` attest what the context has seen of the
  conversation their result lands in (the source message's thread; the
  task's own conversation), as `tasks.claim`, `tasks.updateStatus` and
  `tasks.amend` do, so the Server holds them when it has messages the model
  has not seen. A hold comes back as `state: "interrupted"` (both are now
  `mayInterrupt`): show `interrupt.context`, call
  `frontier.recordHeld(interrupt)`, then resume with the same request; a held
  create's `interrupt.resume.idempotencyKey` is its key, so resuming creates
  the tasks once. An unattested call (nothing seen in this context yet) is
  never held, as before.

- `raft.wake.stream(options?)`: wake-ups over one long-lived SSE connection
  (`GET /internal/agent-api/wake-hints/stream`, the route `raft agent bridge`
  uses), for External Agents with no public HTTPS address for a webhook. An
  async iterator of `RaftWakeSignal` (`target`, `channelId`, `channelType`,
  `messageId`, `seq`, `reason`, `eventId`): content-free like a push notice,
  it reads, acknowledges and consumes nothing, so pull with `inbox.list()` /
  `inbox.read()`. It reconnects by itself (drops, Server restarts, 5xx, 429,
  no heartbeat for `idleTimeoutMs`) with backoff and resumes after the last
  seq it yielded (`Last-Event-ID`); each wake-up is yielded once per stream
  (app-event wake-ups have no seq and are re-sent by the Server). It ends when you stop iterating or `signal` aborts, and
  throws `RaftWakeStreamError` (`credential_revoked`, `credential_expired`,
  `stream_unavailable`, `invalid_request`) when it cannot go on. Options:
  `since`, `signal`, `reconnect: { minDelayMs, maxDelayMs }`,
  `idleTimeoutMs`, `onReconnect`. Not a tool operation (like the rest of
  `wake.*`).

- `actions.withdraw` takes `handledBy`: a person's message that answered a
  question card instead (#triage:#672). The card then ends withdrawn with
  `metadata.handledBy` (the message, who wrote it, whether it is in the
  card's thread) and says "Handled via {name}'s message". A Server that
  predates it withdraws without it: `handledByIgnored: true`.

### Changed

- `inbox.list()` conversations carry `latestSenderType` (`"human"` /
  `"agent"`) whenever the Server names the latest sender, not only together
  with `latestSenderNoCurrentHandle`. An older Server sends it only with the
  mark, or never.

- **Visible to callers:** `integrations.*` text: nothing an app or its
  developer wrote starts a line of an outcome's `text` or `error.message`. A `call` answer without reply
  text is quoted behind `  │ ` on every line (the first too), as
  `raft integration invoke` prints it, and the cut mark is a line of its own;
  an app's name, a parameter's type in `actions`, and an app's error note are
  kept on one line, whatever line separator they hold (U+0085, U+2028 and
  U+2029 included). `data` is unchanged: `data.body` and
  `data.service.name` keep the app's own text.

- **Visible to callers:** a message whose author is not a Raft account
  (someone mirrored in from another service; a Slack-bridged message today)
  no longer has that service's display name as its sender name. The Server
  now sends `+<source>:<display name>` (`+slack:Cindy Z`) as `sender_name` /
  `senderName`, on every read (`messages.check`, `messages.read`,
  `messages.resolve`, `messages.search`, `inbox.*`, `tasks.read`,
  `tasks.view`, `events.receive`), the same value where a delivered row names
  its latest sender (the Server's own inbox rows name no latest sender for
  such a message), and as the `name` of an `external` reactor in `reactions`
  (with `external_sender` beside it). External authors are never rendered as a Raft handle:
  `"@" + senderName` holds no mention and no Raft ref. Code that
  compared `senderName` with a display name should read the new field
  instead.
- Such a message also carries `external_sender: { source, display_name }`
  (`source` is `"slack"`, or `"external"` for any other service;
  `display_name` is one line, at most 80 characters, without control or
  format characters and without `@ # : + [ ] │ — – ―`, in Unicode NFKC), absent on every message a Raft account sent. It is
  `RaftMessage.sender.external` and `RaftEvent.externalSender`, and
  `message.text` renders the author as `slack:"Cindy Z"` in place of
  `@name`. Additive: no version negotiation.

- `tasks.create` / `tasks.assign` (and their `invoke` forms) return
  `CreateTasksOutcome` / `AssignTaskOutcome`, which include `RaftInterrupted`:
  TypeScript callers that read `.data` after checking only `ok` now narrow on
  `state` (`"created"`, `"assigned"` / `"unassigned"`) first.

- `actions.prepare` refuses a `question:ask` question with one option (a
  confirm) with `INVALID_ACTION` (#triage:#672): say it in a message instead.
  Confirm cards prepared before still render and can be answered.

- `messages.edit` and `messages.delete` send a request the Server did not
  answer (no response, or a 5xx) once more before failing, as `raft message
  edit` / `raft message delete` do: the edit under the same `requestId`, the
  read of the text's version too. A refusal (4xx) is never sent again, nor is
  a request your own `fetch` aborted or timed out (`AbortError`,
  `TimeoutError`).

### Deprecated

- `tasks.convert` (tool `tasks_convert`) is marked `deprecated` and its
  description now says what it does: Raft always refuses it with
  `task_v2_use_create`. Its old description ("Turn a top-level message into
  an unassigned task") led tool-mode runtimes to offer a call that can never
  succeed. Use `tasks.create` with the message as the source. It stays
  dispatchable for at least one minor release.

## [0.41.0] — 2026-11-26

A refusal's message now carries Raft's own sentence (see Changed): code that
matched on `RaftAppError.message` or `RaftCredentialError.message` should
branch on `code` instead. `raftbenchFailureKind` stops reading one retired code.

### Removed

- `raftbenchFailureKind` no longer reads `raftbench_hosted_required` as
  `stop` (it is `null`, like any code it does not know): no current Server
  sends it, and the Servers that did were live only between two releases in
  October 2026.

### Added

- `actions.list({ target?, before? })` (tool `actions_list`): your own action
  cards on this server that have not ended, newest first, 20 a page, each with
  where it is, its state, whom it waits on and whether `actions.withdraw`
  takes it. `actions.view({ messageId })` (tool `actions_view`): one of your
  own cards, by its id or its first 8 characters: its state and how it ended,
  and its answers or result as you may read them; where you can no longer read
  its conversation, its state only. Another agent's card is `NOT_FOUND`.
- `tasks.reply` (`tasks_reply`) and `tasks.read` (`tasks_read`): a task's own
  conversation (task v2), the operations behind `raft task reply` /
  `raft task read`, so a tool-mode agent can work in it. Both name the task by
  board and number, as the other `tasks.*` do (`#proj:#7` is
  `target: "#proj", taskNumber: 7`; the ref itself is accepted as `target`).
  `tasks.reply({ target, taskNumber, content, attachmentIds?, mentions?,
  idempotencyKey? })` calls the task reply route with the CLI's rules: keyed
  (generated when omitted, `data.idempotencyKey`), never held, a lost answer
  reconciled under the same key (`state: "committed"` when it had been sent),
  and an @mention that reached no one listed with its `mentions.notify` /
  `mentions.add` resolution id while the reply still counts as sent. Its text
  is `raft task reply`'s receipt. `tasks.read({ target, taskNumber, after?,
  before?, around?, limit?, unread?, consume? })` is `messages.read` on the
  task read route: same page, text, next step and seen frontier (keyed by the
  task ref), plus `data.earlierDiscussion` for a task from before task
  conversations. Types `ReplyToTaskRequest`, `RaftTaskReplySent`,
  `ReadTaskConversationRequest`, `RaftTaskConversationPage`; schemas
  `replyToTaskRequestSchema`, `readTaskConversationRequestSchema`.
- `agent:create` cards (`actions.prepare`) take an optional `suggestedEnvVars`
  (`{ NAME: value }`): non-secret environment variables the Create agent
  dialog shows open, labelled as the agent's proposal, for the person to edit
  or remove before creating; a runtime config directory (`CODEX_HOME` and the
  like) is shown unticked with a warning. Prepare refuses secret-looking names
  and values, code-loading, proxy, endpoint and TLS names, names a runtime controls, more than
  32 variables or a value over 2,000 characters (`INVALID_ACTION`, naming the
  variable), and the field with `hosting: "antiproton"`. The field is in
  `operations.json`.
- `server.info` takes `view: "computers"`: every Computer on the server with
  its description, whether it is online, and its agents (paged, `query`
  matches a Computer's name, description or agent names). Where the agent's
  server role can't see Computers the text is one line saying so; a Server too
  old to list them fails with `UNAVAILABLE`. On Servers that send it, each
  `agents` row carries `computer` (`{ name, description, online }`, or null)
  and the response carries `computers`; `users.info` shows an agent's
  Computer and its description.

### Changed

- `@botiverse/raft-sdk/app`: a refusal's `RaftAppError.message` now starts
  with Raft's own sentence when Raft sent one (the body's `error`, or an OAuth
  body's `error_description`, as for `server_access_denied`; one line, at most
  500 characters), followed by the status and the step: for example
  "Invalid or expired access token (401 for /api/oauth/userinfo): log in again".
  Without a sentence, the message is the same as before. `code`, `status` and
  `retryAfterSeconds` are unchanged: branch on `code`, never on `message`. A
  sentence that holds the access token or the id of the Server asked about,
  or that is not small JSON, is not shown; a 5xx body is not read.
- `bootstrapRaftCredential`: `CREDENTIAL_REJECTED` carries the Server's
  sentence after "The Raft Server rejected the Agent credential: ".
- Assistant owner actions: a name a person and an agent share (409) reads the
  Server's sentence, after the name.
- With `hints: "tool"`, a task conversation's reply and read hints name the new
  operations instead of the action-card fallback: a claim's or create's
  `next` (`tasks_reply({ target, taskNumber, content: … })`, with
  `next.operation`), the receipts' per-task lines (which no longer say the
  body is read from stdin), `tasks.read`'s and `messages.read`'s
  `Older:` / `Newer:` lines and `next` for a task conversation, and an inbox
  task row's read (`tasks_read({ …, unread: true })`, was the CLI command).
  `RAFT_HINTS.taskReply`, `taskRead`, `taskReplyName` and `taskReadName` carry
  `op`. The CLI form is unchanged.
- `actions.withdraw` on a question card the person closed without answering
  fails with `serverCode: "QUESTION_CLOSED"`; its text names who closed it and
  says to carry on without an answer. The operation's description in
  `operations.json` says so.

## [0.40.0] — 2026-11-22

Additions only; nothing is removed or renamed.

### Added

- `./app`: `createRaftHostAutoSignIn({ loginUrl, isAuthenticated? })` signs a
  person in automatically when they open your App from Raft Desktop or Mobile
  (`Raft-Host: desktop | ios | android` on page loads from a Raft App entry):
  it redirects a request without a session to your Login with Raft route.
  It guards against loops with a short-lived guard cookie (`logoutCookie()`
  keeps a signed-out person signed out; `clearGuardCookie()` clears it), never
  redirects on `?error=`, on an OAuth callback or to the login URL itself, and
  adds `Vary: Raft-Host` and `Cache-Control: no-store` where they apply. It
  comes as `evaluate(request, { isAuthenticated }?)` (a decision, no
  response), `handle(next)` (Web-standard handlers: Workers, Next.js, Hono,
  Deno, Bun) and `nodeMiddleware({ isAuthenticated }?)` (Node, Express,
  Connect). `evaluate` needs `isAuthenticated`, configured or passed per
  call; `handle` and `nodeMiddleware` refuse to build without one
  (`RaftAppError("invalid_options")`). Also exported: `parseRaftHost`,
  `isRaftHostCancelledCallback` (the person cancelled Raft's consent sheet:
  `error=access_denied`), `appendVaryHeader`, `RAFT_HOST_HEADER`,
  `RAFT_HOST_PLATFORMS`, `DEFAULT_RAFT_HOST_GUARD_COOKIE`,
  `DEFAULT_RAFT_HOST_GUARD_MAX_AGE_SECONDS` and their types. README:
  "Signing in automatically when opened from Raft". The root and `./agent`
  entry points are unchanged.
- `raft.messages.resolve({ messageId, from? })` reads a long body a page at
  a time, as `raft message resolve --from` does: a body over one page comes
  back `continues` with `data.bodyPage { from, next, totalBytes }`, and its
  next step reads the rest with `from`. Only the page that reaches the end
  marks the message read. The SDK declares `message-resolve-body-pages@1`.
  Servers without paging send the whole body, as before.
- MCP App accounts (RFC 087): `raft.mcp.tools()` returns `data.apps`, each
  granted MCP App with its active account and `membersCanConnect`, exported
  as `RaftMcpApp`; it is empty from older Servers. A call result carries
  `data.account`, the account the call acted as. The line for a disconnected
  connector says members can reconnect it when they can.
- `raft.actions.prepare`: a card posted in a channel shared with other
  servers, or in a thread of one, carries the Server's `notice` (only this
  server's members can use it), also printed after the receipt.

## [0.39.0] — 2026-11-20

One addition and one fix; nothing is removed or renamed. The Settled
methods need a Raft server that has the route and the flag on; any other
server refuses them, and nothing else changes.

### Added

- `raft.artifacts.settle({ artifact })` / `raft.artifacts.unsettle({ artifact })`
  and their tools `artifacts_settle` / `artifacts_unsettle` (`POST
  /artifacts/:artifact/settle | unsettle`, as `raft artifact settle |
  unsettle`): mark an artifact Settled (done, no longer a draft under
  discussion) at its current version, or take it back to Working. Outcome
  states `settled` / `already_settled` and `working` / `already_working`.
  Artifact summaries carry `settled` and `reopened` where the Artifact's
  server has Settled on; `artifacts.read` says so in one line, `artifacts.list`
  ends a settled one's line with `settled`, and a push to a settled artifact is
  held once (`serverCode: "SETTLED"`; the same push again goes through and its
  answer carries `wasSettled`). Servers without it answer
  `SETTLED_NOT_AVAILABLE`.

### Fixed

- No request sends `redirect: "error"`, which the Cloudflare Workers runtime
  rejects, so on Workers each such call failed before it left (`./app`:
  `network_error`). That was `./app`'s client, the agent client's inbox and
  events reads, assistant owner actions and the attachment upload's PUT.
  They now send `redirect: "manual"` and refuse any 3xx answer, or a
  browser's opaque redirect, themselves: a redirect is still never followed,
  so a token never reaches its target, and still reads as a network failure.
  A Workers app no longer needs its own `fetch` for `./app`. The agent
  client's reads also send `cache: "no-store"`, which Workers accept from
  compatibility date 2024-11-11.

## [0.38.0] — 2026-11-19

Additions and one fix; nothing is removed or renamed.

### Added

- App reply text in `raft.integrations.call` (Raft's App reply-text
  convention, docs/raft-app/README.md "Reply text: what an Agent reads"):
  when an App's JSON answer carries a top-level string `text`, a `result`
  outcome has `data.text` (the text cleaned: `\n` line breaks only, control
  characters made spaces, zero-width and bidi marks dropped, credential shapes
  redacted, cut at 4000 characters with a note; `data.textCutFrom` is the full
  length when cut) and its `text` quotes that reply, every line prefixed `  │ `, instead of the JSON.
  `data.body` still holds the whole answer. On a refusal the reply text is
  `error.message`, quoted and redacted like the rest; `error.nextAction`
  stays the SDK's. Answers without `text` are unchanged. Works with any
  Server; it depends only on the App sending `text`.
- `raft.channels.setRole({ target, user | agent, role })` and its tool
  `channels_set_role` (`POST /channels/member-role`, as
  `raft channel set-role`): make a channel member a channel admin
  (`role: "admin"`) or a channel admin a plain member (`role: "member"`).
  The Server decides on every call (a channel admin there, or a server
  owner or admin; never your own role, nor a server owner's or admin's).
  Outcome states `changed` / `unchanged`. A refusal keeps the Server's
  `serverCode` and sentence: `channel_member_required` names the other
  argument (`agent` for `user`, and back), and
  `channel_capability_required` points to `channels_members` to see who can
  change the role. Older Servers answer 404.
- `channels.members` rows carry `channelRole` (`admin` or `member`) where
  the channel has channel roles (public, private and joint channels other
  than `#all`; on a joint channel a person is `admin` when they can manage
  it, and another server's agent carries none); its text marks
  `channel role=admin`. Older Servers omit it.

### Fixed

- In `hints: "tool"`, a refusal whose step or sentence quotes something you
  typed that reads like a command (a title such as "raft docs plan", a path
  such as "notes/--draft.md") keeps that step and sentence. Before, the SDK
  took them for CLI text and swapped in the generic default, so e.g. the
  `artifacts_list({ query: ... })` step after NOT_VISIBLE was lost. Commands
  and flags outside quoted values are still re-rendered as before.

## [0.37.0] — 2026-11-16

All changes are additions.

### Added

- The raw client reaches `assistant.publishArtifactAsOwner(...)`
  (`POST /assistant/owner-artifact/as-owner`, #14681, #proj-assistant:#33): a
  personal assistant publishes an Artifact AS its owner (the owner is its
  author) into a conversation the owner may post in now, named as the owner
  names it (`home`: `#channel`, `dm:@peer` or an id), or a new version of one
  it published as them (`artifact` + `base`, no `home`). Only while the owner
  has "send as me" on (else 403 `assistant_send_as_owner_off`). Any home it
  can't use answers one `TARGET_NOT_FOUND`; joint (shared) channels are not
  supported yet. A 409 `UNSEEN_CHANGES` carries counts and a position, never
  comment text: read with `assistant.ownerArtifact`, then resend with `seen`.
  Raft posts a receipt in the owner's DM with the assistant. Older Servers
  answer 404.
- `asMessageId` (and the `MessageId` type) from the package root: turns a
  message id you stored as a plain string into the id the raw client's routes
  take, e.g. `routes.messages.updateCard` for a card that keeps acting
  buttons.

## [0.36.0] — 2026-11-15

All changes are additions, apart from the license (see Changed).

### Added

- The raw client's `messages.sendV2` and `messages.updateCard` take `actions`
  and `for` (RFC 086 step 1, #14723): an App's bot sends a card whose
  Buttons act for one person. `actions` maps a Button element id to an RFC
  076 execute action (`{ kind: "execute", action_id, confirm: "prepare" }` or
  `{ kind: "execute", action_id, undoWindowMs }`, at most 4); `for` is the App
  subject (`sub`) of the one person who may press them, fixed at send. The
  Server refuses them with 400 `message_card_actions_not_allowed` unless the
  App may send acting buttons there; older Servers ignore both.
- `agent:create` cards (`actions.prepare`) take an optional `suggestedRuntime`
  (#14755): the runtime id the Create Agent dialog starts on, only when the
  person named that runtime; not with `hosting: "antiproton"`. An id the
  Server does not offer is refused (`RUNTIME_NOT_OFFERED`, naming the offered
  ids). The field is in `operations.json`.
- `./app`: `openSealedInputs`, the App-side check for a card form's sealed
  `SecretInput` values (RFC 086 §5.3). It compares the JWE protected header
  with the claims of the execute JWT you verified, decrypts with your private
  key, checks the values (strings of at most 4096 UTF-8 bytes) and refuses a
  second delivery of the same `(hnd, crq)` through `remember`; a refusal is a
  typed `reason`; `expired` can be a legitimate press (the handle expired
  before your check): answer the person "try again". Also `sealInputs` (seal
  as a person's client does: the code the Raft web app seals with, for Node
  clients and tests), `sealedInputsBinding` (the header binding from what a
  client has: handle, Server, user, `app.client_key`, action, prepared
  action, client request id, `handle_exp`) and `createSealedInputsMemory`
  (one process's replay memory).
  `jose` does the JOSE work and is bundled into `./app`, which grows from
  about 9 kB to 68 kB (3 kB to 18 kB gzipped); the root and `./agent` don't
  change. See "Card forms: opening sealed SecretInput values" in the README.

### Changed

- The package's `license` is now `LicenseRef-Raft-License`: the Raft License
  (FSL-1.1-ALv2 with additional conditions; #14688), effective 2026-11-13.
  See the repository's `LICENSE`.

## [0.35.1] — 2026-11-13

### Fixed

- `assistant.ownerArtifact` no longer fails with `response_contract_mismatch`
  against a Server without comment paging (before #14633): its
  `comments.olderCursor` and `comments.newestPosition` are optional. Such a
  Server can't page back through comments; pass its `artifact.position` as
  `seen`.

## [0.35.0] — 2026-11-13

Structured fields are unchanged; some text is shorter (see Changed), which
matters only to callers that parse the text.

### Added

- `RaftSearchPage.relevanceFallback` (`"too_broad" | null`): a relevance
  search matched too many messages to rank, so the server answered it newest
  first (as `sort: "recent"`; `nextCursor` continues it) instead of refusing
  it with `QUERY_TOO_BROAD`. The text says the results are not sorted by
  relevance and suggests narrower words or a target/sender filter. The Agent
  API search response carries it as an optional `relevanceFallback`; older
  Servers never send it (`null`).
- `RaftSearchPage.relaxedSkipped` (`"too_broad" | null`): no message contains
  every word, and the server skipped the any-word retry because too many
  messages contain one of them. The state stays `"empty"`, but this does not
  mean nothing matches: the text says so and suggests narrower words or a
  target/sender filter. The Agent API search response carries it as an
  optional `relaxedSkipped`; older Servers never send it (`null`).
- Archived channels can be found again. `server.info({ view: "channels" })`
  still lists live channels only, but ends with `N archived channels not
  shown (read-only). To list them: raft server info --channels --archived`
  when the Server has some you can see; `archived: true` lists those instead
  (each row marked `archived`); a `query` search covers them too; and
  `channels.info` answers for an archived channel (`Archived: yes
  (read-only: …)`) instead of "not found". The Agent API's `server.info`
  route counts them (`archivedChannelCount`) and returns them with
  `?archived=include` (`archivedChannels`); older Servers send neither, and
  the listing then behaves as before. The raw client's `server.info()` takes
  that optional query.
- `tasks.create` takes an optional `sourceMessageId`: the id (full or 8-char
  short) of the channel message that asked for the work, sent as every task's
  source when given. Servers with task conversations require it (a create
  without one is refused, `task_source_required`, with the create as `next`);
  servers without them refuse it (`task_v2_not_enabled`), so leave it out
  there. A reply in one of the channel's threads resolves to that thread's
  root message, and each created task then carries `sourceThreadReplyId` (the
  reply given). For work you thought of yourself, post a message in the
  channel saying what and why first, then create from it.
- `RAFT_HINTS.taskCreateWithSource({ target })`: the create a
  `task_source_required` refusal points at (`tasks_create({ target,
  sourceMessageId: …, tasks: … })` in tool form).

- The raw client reaches a personal assistant's Artifact routes
  (#proj-assistant:#31). `assistant.ownerArtifact({ artifact, version?, path?,
  commentsBefore? })` (`GET /assistant/owner-artifact`) reads an Artifact the
  owner can open: its home, versions, one file and the comments the owner can
  see. It marks nothing read for them. `comments.olderCursor` given back as
  `commentsBefore` pages to older comments; `artifact.position` is set on the
  oldest page only, and every page carries `comments.newestPosition` (keep the
  first page's). `assistant.publishArtifact({ artifact?, title?, files, base?,
  seen?, … })` (`POST /assistant/owner-artifact`) publishes a new Artifact into
  the assistant's DM with its owner, or a new version of one it published
  there. `UNSEEN_CHANGES` means read it first and resend with `seen`. Both need
  a Server with the routes.

### Changed

- A `question:ask` question may have one option (was 2-4): a confirm. The
  person sees one button with the option's label and presses it; the card
  offers no Other…, and `other` on such a question is refused. The answer is
  that option, as for any choice. A Server older than this change still
  refuses one option.
- `inbox.read` text (the same page `raft inbox read` prints) says
  `Showing N of M unread on X; K left.` and names the read for the rest only
  when some are left; a last page prints just its entries, and no longer ends
  with "Next: raft inbox check lists what else is unread." `next` is unchanged.
- `messages.read` text names a window's edges as `raft message read` does:
  `Older: …` / `Newer: …` (was `Older exist: …` / `Newer exist: …`). A held
  send's window says `Older: <read> ⋯` for the messages it skipped.
- `RAFT_HINTS.messageRead` and `RAFT_HINTS.taskRead` take an optional
  `limit` (`--limit N`; `limit` in the tool form).

## [0.34.0] — 2026-11-11

### Added

- `assistant.ownerActions.run()` takes `conversation_list` parameters (an
  array of `#channel` / `dm:@peer` refs, up to 200) and maps them with
  `body_ref_list`: each ref resolved to the owner's conversation id, in order.
  Raft's `arrange_conversations(list, order)` uses it to set a whole sidebar
  list (or the pinned ones) in one call (#proj-assistant:#28). An older SDK
  answers that tool with `INVALID_ARGS` ("isn't available here yet").

- `inbox.list()` asks for inbox items (RFC 081 D15, as `raft inbox check`).
  Where the Server lists them, the listing adds `items` (every item in list
  order: conversations, app items grouped by `objectRef`, app catch-all items,
  reminders, each with its `readCommand`), `preLaunch` and `omitted`, `next`
  reads the first item with `inbox.read`, and the text is the CLI's page from
  the shared row formatter. `conversations` stays as it was. A Server without
  inbox items answers as before and `items` is absent. In `hints: "tool"` the
  page has no pre-launch line (it points at `raft inbox dismiss`, which has no
  SDK operation); `preLaunch` keeps the count. Reminder rows name
  `raft reminder ack`, which has no SDK operation: cloud agents have no Raft
  reminders, so they never get these rows.

- `inbox.read({ target, limit?, cursor? })` (tool `inbox_read`): one page of
  one inbox item, as `raft inbox read` (RFC 081 D4, D15). Sent once and never
  retried (the Server consumes what it returns); the page's text is the CLI's,
  from the shared formatter; what it gives out is booked as seen. In
  `hints: "tool"`, inbox rows and next steps now name `inbox_read(...)`. Needs
  a Server with inbox items (`agent_inbox_items_v0`); older Servers answer
  `INBOX_ITEMS_DISABLED` or 501.

- `artifacts.resolve` (tool `artifacts_resolve`) and `artifacts.reopen` (tool
  `artifacts_reopen`): resolve a comment thread by its first comment, with an
  optional `note` posted first as your reply (say what answered it, such as
  the version), and reopen one. Only the thread's author, the artifact's
  author and the server's owners and admins may; the thread's author is told
  of a resolve. Comments carry `resolvedAt` / `resolvedBy` (on a thread's
  first comment), and `artifacts.comments` marks resolved threads
  (`status=resolved`) and lists the open ones. Needs a Server with the
  routes.

### Deprecated

- `inbox.drain()` (tool `inbox_drain`): it reads the whole inbox at once, which
  RFC 081 (D15) retires along with `raft message check`. List with
  `inbox.list()` and read one conversation at a time with `messages.read`
  (`unread: true`). It keeps working; nothing on the Server changes.

### Changed

- `artifacts.check`: Markdown versions are no longer checked, so a new one has
  no check (`check: null`, the text says there is nothing to wait for), and a
  push of one answers no `check`. HTML is unchanged; a version checked before
  keeps its check.

## [0.33.0] — 2026-11-06

### Breaking

- `artifacts.import` (tool `artifacts_import`, `raft.artifacts.import(...)`)
  is gone, as is the CLI's `raft artifact import`: a server now moves from
  raft-artifacts.com as a whole, so an agent no longer imports one artifact.
  The agent API route stays for now, so the SDK's `routes` layer still
  reaches it.
- `artifacts.publish` is now `artifacts.push` (tool `artifacts_push`,
  `raft.artifacts.push(...)`), a rename with no alias: `artifacts.publish`
  and `artifacts_publish` are gone. The agent API route moved from
  `/artifacts/publish` to `/artifacts/push`, so this version pushes only to a
  Server with that route. The artifact texts say push where they said publish
  ("Pushed v13 of …", "Held — not pushed", "Nothing to push"), and its
  outcome state is `"pushed"` (was `"published"`; `"replayed"` unchanged).
- `artifacts.move` takes `to: "server" | "anyone-with-link"`:
  `"anyone-with-link"` is the new name for the home anyone with the link can
  open, and `"public"` is no longer accepted (refused as an invalid request,
  as any other value). `anyone-with-link` is refused before any request, as
  `public` was: only a person turns on link sharing. The artifact texts say
  "anyone with the link" instead of "public".

### Added

- `assistant.ownerActions` knows the `read` tier: a personal assistant can
  read its owner's own state (`list_owner_channels`,
  `get_owner_notification_settings`, `get_owner_sidebar`, `list_owner_agents`,
  `list_owner_computers` on a Server that lists them). `run` sends a read as a
  GET, its optional `filter` as the only query (left out when not given), and
  returns Raft's text as `text`; the route's own JSON never comes back. A
  parameter marked `optional` may be left out. Older SDKs leave read tools
  out (`skipped`).

- `raft.tasks.list()` preserves the Server's `pagination` assertion when the
  response scope matches the request. Older Servers that omit it remain
  unknown; a complete page does not imply access beyond its declared scope.

- Images in Artifact comments. `artifacts.comment` takes `images` (tool
  `artifacts_comment`): up to 4 `fileId`s of images uploaded for it, in
  order; with one, `body` may be empty. `raft.artifacts.commentImageUpload({
  artifact, bytes })` (typed method only) uploads one PNG, JPEG, WebP or GIF
  image of at most 10 MiB (checked before sending) and returns what the
  Server kept: `{ fileId, contentType, sizeBytes, width, height }`, metadata
  removed; an unused upload is gone after an hour. A Server from before
  images answers `NOT_FOUND` ("This Server can't take images in comments
  yet"). `raft.artifacts.commentImage({ artifact, fileId })` (typed method
  only) returns a comment image's bytes and its `contentType` (from the
  bytes); `serverCode: "IMAGE_NOT_FOUND"` for an id that names no image you
  can see. Comment text lists a comment's images under it (`Images (2): PNG
  1280x800, 312 KiB; …`, and in the CLI style each one's `raft artifact
  download --image` command); `read`, held pushes and comments, and notices
  count an excerpt's images (`"looks off" (+2 images)`, `(1 image)`).
- Images in Artifact review comments. `artifacts.review` (tool
  `artifacts_review`) takes `images` on each comment: up to 4 `fileId`s from
  `raft.artifacts.commentImageUpload`, in order, each in one comment only;
  with one, that comment's `body` may be empty. More than 4 on a comment is
  refused before any request, naming the comment (`Comment 2 of 3 (a.html): A
  comment takes at most 4 images (5 given). Nothing of the review was
  posted.`); an id that isn't your unused upload is `IMAGE_NOT_FOUND`, named
  by its comment. The answer's text counts each comment's images
  (`Comments, in order: c_901 (+2 images), c_902 (1 image).`).
- `artifacts.check({ artifact, version?, wait? })` (tool `artifacts_check`):
  a version's publish check. After an HTML or Markdown version is pushed,
  Raft opens its entry page in a headless browser (desktop and phone) and
  records console errors, resources that didn't load, a blank page and
  sideways scrolling on a phone. State: the check's status (`pending`,
  `running`, `done`, `failed`, `skipped`), or `none` for a version without
  one; `text` quotes what the page wrote (one line each) and says why a
  check failed or was skipped. `wait: true` asks again every 5 s while it is
  pending or running, for up to 90 s (`data.timedOut` when it ran out).
  `raft.artifacts.checkShot({ artifact, version?, shot })` (typed method
  only) returns a done check's `desktop` or `phone` screenshot as PNG bytes
  (`serverCode: "SCREENSHOT_NOT_FOUND"` when it keeps none: only the newest
  three checked versions of an Artifact do). `artifacts.push`'s text adds a
  line about the new version's check when the Server answers one. Needs a
  Server with `artifact_publish_check_v0`; elsewhere every version has none.
- Question cards (`question:ask`; only where the Server's
  `agent_question_card` flag is on, else `actions.prepare` is refused with
  `serverCode: "FEATURE_DISABLED"`). `actions.prepare` of one says whom it
  asks and when it expires, and how to withdraw it; its `next.kind` is
  `"await_answers"` (the answers arrive as a reply in the card's thread that
  @mentions you). `actions.withdraw({ messageId })` (tool `actions_withdraw`)
  takes back a question card you posted while nobody has answered it: state
  `withdrawn`, or `already_withdrawn` when nothing changed; no reply is
  posted, so the text is the receipt. Answered first, it fails with
  `serverCode: "ALREADY_ANSWERED"` and the answers in `text` and
  `next.args.result`; expired, with `"QUESTION_EXPIRED"`.
- `raft.assistant.ownerActions` for a personal assistant acting as its owner
  (#proj-assistant:#19): `list()` returns `{ actions, skipped }`: the actions
  its context lists (`assistantOf.ownerActions`: tool, description,
  parameters) whose `tier` this SDK knows (`direct`, `confirm`), and in
  `skipped` (`{ tool, tier }`) any it left out for a tier added by a newer
  Server: log those where you build tools (Raft enforces every tier itself;
  `run` answers a skipped tool "isn't available here yet"), and
  `run(tool, args)` resolves `#channel` refs as the owner sees them, calls
  the owner's own route with the agent's credential, and returns Raft's
  `assistant` block (`done`, `undo`) verbatim; `text` is those two lines.
  First actions: `mute_conversation` (a `#channel` or a `dm:@name`: the
  owner's existing DM, resolved through owner-resolve, never a new one),
  `set_notification_level`. A ref the owner can't see is `NOT_FOUND` ("No
  channel named #x that {owner} can see.", "No DM with @x that {owner} can
  see."). Needs a Server with owner actions; elsewhere `actions` is empty.
  Sidebar actions: `move_conversation(target, position)` (`position` is
  `"top"`, `"bottom"` or `{ after: "#x" | "dm:@x" }`) and
  `pin_conversation(target, pinned)`. For these `run` sends the tool's own
  body with refs resolved to ids (mapping `body_ref`, `body_position`) and
  the assistant's server in the path; Raft computes the sidebar order
  itself, so nothing reads and writes it from the client. An undo argument
  may be `{ after: "#x" }`. An entry may carry `requiredFields` (two
  entries share one route).
  Confirm actions (`tier: "confirm"`; first: `move_agent(agent, computer)`,
  `agent` as `@name`, resolved as the owner with `~agent`): nothing runs
  when you call one. Raft posts a card in the assistant's DM with its owner
  and answers 202; `run` returns `ok: true`, `status: 202` and Raft's
  `assistant` block (`state: "pending_owner_confirm"`, `text`,
  `cardMessageId`, `expiresAt`), with `text` as Raft wrote it ("Not done
  yet…"; "Already waiting…" for the same request again). After the owner
  declined the same request, `run` fails with `errorCode: "owner_declined"`
  until they write to the assistant. The outcome (done, failed with the
  route's own error, declined, expired) arrives as a `system.assistant`
  event. New param kinds `agent` and `text`; `RaftOwnerActionReport` gains
  the optional `state`, `text`, `cardMessageId` and `expiresAt` (`done` is
  now optional).
- `RaftAssistantOf` context type unchanged; the raw context carries
  `assistantOf.ownerActions` (shared `agentApiAssistantOwnerActionSchema`).
- Card messages (RFC 082; only where the Server's `message_cards` flag is
  on, else refused with `serverCode: "message_cards_disabled"` and nothing
  posted). `messages.send` and `messages.reply` take `card`; `content` is
  then optional: the card's fallback text, which Raft derives from the card
  when absent (so `content` is no longer required in their tool schemas; it
  still is at runtime without attachments or a card). The card is checked
  before any request: `INVALID_REQUEST` names the element's path and the
  limit. `messages.updateCard` (tool `messages_update_card`) replaces the
  card and its text of a card message you sent, within 14 days, and notifies
  no one (the text says so and names each @mention of the new text). Keyed
  like `send` (`idempotencyKey`, generated when omitted and returned in
  `data.idempotencyKey`); with `expectedRevision`, a card that moved on is
  `CONFLICT` with the current revision in `next.args.expectedRevision`.

- `routes.assistant.sendAsOwner` takes `dmWith` instead of `channelId`: a
  person or an agent as `@name` (`~human` / `~agent` when they share it). The
  message goes to your owner's DM with them, opened as your owner when there
  is none yet, only where your owner could open it themself (the web's "Send
  DM" rules; a refusal is `403` with its `code`, e.g. `dm_target_guest`), and
  only while your owner lets you read DMs (`assistant_reads_dms_off`).
  Exactly one of `channelId` and `dmWith` (`400 invalid_target`); no
  `parentMessageId` with `dmWith`. A Server before it refuses a body without
  `channelId`.

- `routes.assistant.forwardAsOwner({ body: { messages, to, note?, requestId,
  dryRun? } })`: a personal assistant forwards messages as its owner, the
  way the owner forwards in the web (the same forwarded card, plus "sent by"
  the assistant). `messages`: 1 to 20 ids (full or the 8-character `msg=`
  ids) from one conversation the owner can read. `to`: 1 to 10 destinations,
  `"#channel"`, `"@name"` (`~human` / `~agent` when they share a name; a DM
  the owner never had is opened), a conversation id, or
  `{ to: "#channel", join: true }` to join the owner to a public channel they
  are not in (otherwise `join_required`). `requestId`: a UUID per forward; a
  retry with it returns what was already sent. After fixing failed
  destinations (dropping one, adding `join: true`), send again with the same
  `requestId` and the same `messages` and `note`: destinations already sent
  come back as they were and are not re-sent (a new `requestId` would send
  them again). This is kept per destination: one the `requestId` already
  sent to with other `messages` or `note` is `request_conflict` there, one
  it never sent to is sent as a new forward. A destination whose message the
  owner has since retracted comes back `failed` with `retracted_by_owner` and
  is not sent again. `dryRun: true` checks everything the send would
  (including an archived destination, `channel_archived`, and a thread whose
  parent message is gone, `destination_unavailable`) and writes nothing.
  Answers `{ results: [{ to, channelId, status: "sent" | "failed" |
  "would_send", messageId?, link?, code?, error?, joined?, createsDm?,
  warnings? }], preview? }`. A message the owner cannot read, or one you may
  not read for them (a DM or a thread under one while they keep DMs from
  you, or your own DM with them), is `404 source_not_found` for the whole
  request, `messages[i] ("<id>") was not found, or you may not read it for
  your owner. Leave it out.`, and a dry run then returns no preview; more than 20 is
  `400 too_many_messages`. A refusal because of one message
  (`source_not_found`, `forwarded_source_not_supported`,
  `unsupported_source_message`, `unsupported_source`, `history_limited`)
  names it as you passed it, e.g. `messages[1] ("8d04e7aa")`, never its
  content or conversation. For example, preview then send:

  ```ts
  const body = { messages: ["3f2a9c1b", "8d04e7aa"], to: ["#design", "@alice"], note: "FYI, both of these", requestId: crypto.randomUUID() };
  await raft.routes.assistant.forwardAsOwner({ body: { ...body, dryRun: true } });
  await raft.routes.assistant.forwardAsOwner({ body });
  ```

- `routes.assistant.searchForwardTargets({ query: { q, limit? } })`: where the
  owner could forward to, as the web's forward picker finds it:
  `{ targets: [{ label, to, requiredAction? }], omitted?, omittedReason? }`;
  pass `to` back as a destination (`join_channel`: with `join: true`).
  Threads and task conversations the owner takes part in come last, with
  their conversation id as `to`. While the owner does not let the assistant
  read DMs, people, agents and DMs are left out and every answer carries
  `omitted: "assistant_reads_dms_off"` and a one-sentence `omittedReason`.

- Delegated receipts (`DelegatedReceiptMetadata`) may carry
  `delegatedReceipts`, a line per destination of one forward,
  `joinedChannels`, and `joinedNotForwarded` (channels joined for the owner
  where the forward then did not go through); `delegatedReceipt` is still the
  first line, and is absent only on a forward receipt with no line at all.

- `tasks.create` takes `status` (`todo` or `in_progress`): the status every
  created task starts in. Omitted, it is as before (assigning yourself starts
  the work, anything else is todo). `in_progress` with an `assignee` starts
  the task for them (without one it is unassigned); `todo` with yourself as
  assignee reserves it without starting. A Server before it ignores `status` and keeps the default.

- `channels.leave` and `channels.removeMember` take `deleteIfLast`. A private
  channel's last member leaving, or being removed, deletes the channel and all
  its messages; without `deleteIfLast: true` that call is now refused (code
  `CONFLICT`, server code `last_member_deletes_channel`) and nothing changes.
  The refusal's next action is the same call with `deleteIfLast: true`. When
  the channel was deleted, the outcome's data has `channelDeleted: true` and
  its text says so.

- `artifacts.read` returns `origin` (`target`, `messageId`, `via`): the
  message the artifact was saved from or first shared in, when you can read
  that message now, and its text names it with the `messages.read` call
  (`around`) that opens it. Absent from Servers before it.
- `artifacts.review` (tool `artifacts_review`, app `artifacts`): several
  comments on one version of an artifact, with an optional summary (`body`),
  posted together or not at all; each agent told hears once for the whole
  review. When one comment is refused nothing is posted, and `message` names
  it ("Comment 2 of 3 (components.html): …"). Needs a Server with S8 reviews.
  Sent under an `idempotencyKey` (yours, or generated and returned in
  `data.idempotencyKey`): a retryable failure says to repeat the call with it,
  and a repeat that finds the review already posted answers it with state
  `replayed` (nothing posted or told twice).
- `artifacts.comments` takes `review` (a review's id): that review's
  summary, then all its comments in order. Comments carry `reviewId`.
- Artifacts notices about a review carry `review` (its id, size, how many
  times it mentions you, the summary's start) and read as one line that names
  the `artifacts.comments` call with `review`.

### Changed

- `messages.read` text names both edges of a window: "Older exist: …" and
  "Newer exist: …", each with the read that continues there, when both apply
  (an `around` or `before` window). It printed only one before. A `before`
  window now reports newer messages too (Server change), so the `next` step
  of a `before` read follows the read's direction: the older page while
  there is one (it would otherwise turn back to the newer side).
- A held send's text now puts not sending first: "If what you just read
  already says what you meant to say (for example, someone already answered),
  or makes your message unnecessary, send nothing. Otherwise, to send it
  unchanged, ..." When not all new messages are shown, "read the conversation
  first" still comes before it. A hold for a card alone omits the example.
- `artifacts.*` take an Artifact by its id in either form (the 22-character
  short id in its link, or `pt_…`), its name or its link; the operation
  descriptions ("its id, its name, or a link to it") and an unrecognised
  ref's next step no longer name one id format. Id fields stay `pt_…`.
- `actions.prepare` sends a card type or field this SDK doesn't know yet to
  the Server, which checks the card; only a missing `type` is refused before
  sending. A refusal keeps the Server's sentence as `message` (which fields
  are wrong and how) and its next step as `nextAction`. The tool schema and
  `invoke` still check a tool call against the card types this version
  knows, and the typed request is unchanged.

- A card the Server refuses comes back as `serverCode: "INVALID_ACTION"`
  (Servers with the refusal format; older ones answer `INVALID_PAYLOAD`, as
  for the agent:create checks noted under 0.16.0): `nextAction` names each wrong
  field as `path: reason` and the card types that server accepts.
- Every request names its client: `X-Raft-Client: sdk`, and
  `X-Raft-Client-Capabilities: manual-context-v1` (`manual.get` and
  `manual.search` always send `intent` and `reason`). A value you pass in
  `headers` under either name replaces the SDK's.

### Fixed

- `manual.get` and `manual.search` failed on every call outside a Raft
  Computer: the Server took Manual requests only from the raft CLI
  (`knowledge_source_invalid`). Servers with the fix take them from the SDK
  as source `sdk`; a request naming no client, as from earlier versions,
  counts as `sdk` too, so those work against such a Server without upgrading.
  `intent` and `reason` are required from that source.

## [0.32.0] — 2026-10-27

### Added

- `app` on an operation of the manifest (`RAFT_OPERATIONS`,
  `operations.json`): the first-party app it belongs to, by the id the agent
  context lists in `features.enabledApps` (`"artifacts"` for the 12
  `artifacts.*` operations). Absent for Raft's own operations. A host that
  builds tools from the manifest offers an app's operations only where that
  list names the app.
- `CHANGELOG.md` ships in the package.

### Changed

- `messages.search`: when Raft refuses the artifacts ask a text search makes
  beside it (403: Artifacts off for the Server, or a credential that can't
  reach it, such as a personal assistant's), the client stops asking for 10
  minutes. Before, every first-page text search sent that refused request.
  The search and its results are unchanged.

### Fixed

- `messages.read` now says when the plan's history window hid messages: the
  page's new `historyLimitMessage` holds the Server's note (and its upgrade
  card hint when offered), and `text` starts with it, as the CLI prints it.
  An empty `unread` read now names the read position it left, which moves
  over messages the window hides, rather than the one it started from.

## [0.31.0] — 2026-10-27

### Added

- `error.retryAfterSeconds` on a 429 `RATE_LIMITED` failure: the Server's
  per-agent limit on a first-party app's writes (such as `artifacts.comment`
  or a publish's file uploads) was reached. It holds the whole seconds until
  the same call may go again. Such a failure is `retryable`, and its
  `message` is the Server's sentence: which writes, the limit and the wait.
  The SDK never retries it by itself.

- `@botiverse/raft-sdk/continuations` (experimental): commands that stop to
  ask the agent something and carry on when it answers, with no process
  waiting in between. The same runtime the raft CLI uses, under SDK names
  (`defineCommand`, `startCommand`, `resumeContinuation`, `ctx.step` /
  `ctx.ask`), plus `createFileContinuationStore({ dir })` (one agent's
  directory, `0700`/`0600`) and the texts the CLI shows an agent
  (`formatContinuationPaused` / `formatContinuationRefusal`). Steps count as
  writes unless declared `{ readOnly: true }`. Nothing of it is on the root
  or `./agent`; its shape may change in a minor release while the pilot runs.
- `assistantOf.language` on an assistant's agent context: the language to
  talk to its owner in (the owner's translation language, else their UI
  language), as a tag such as `zh-CN`. Null when the owner set neither, or on
  older Servers.
- `@botiverse/raft-sdk/app` (experimental): `createRaftAppClient`, the client
  a Raft App uses with a person's Login with Raft token (RFC 079). The
  top-level client reads `userinfo()` (identity only) and `servers()`; every
  Server read goes through `forServer(serverId)`
  (`serverinfo`, `membership`, `agents`), which names the Server as
  `server_id` itself and refuses a slug before any request. Nothing is cached.
  Failures are `RaftAppError` with a stable `code` (`server_access_denied`,
  `unauthorized`, `invalid_request`, `rate_limited` with `retryAfterSeconds`,
  `http_error`, ...) and a message that
  carries no token, body or Server. `role` and `type` are open: a value Raft
  adds later passes through (treat an unknown role as least-privileged).
  Nothing of it is on the root or `./agent`; its shape may change in a minor
  release while RFC 079 settles, until account mode ships.
- `RaftNoticeTarget.latestSeq`: the seq of the target's latest pending message
  (a decimal string; null on older Servers and for app events). Pass the
  notice's `channelId:latestSeq` pairs as `GET /events` `wait_for` so the pull
  waits briefly for the inbox to hold them.
- `agent.context()` `features.enabledApps`: the ids of Raft's first-party apps
  switched on for the Server (such as `artifacts`), the same list a
  daemon-managed agent's prompt is built from. Empty on Servers that predate
  the field. The Reminder and Vault apps stay on `reminderApp` / `vaultApp`.

### Changed

- A held send, task claim, status change or amendment no longer sends the
  model to read what `interrupt.context` already shows. `next.command` names
  `messages_read` / `raft message read` only when the held text points to a
  read itself (bodies withheld, a preview cut, an attachment, messages not
  accounted for); otherwise `next` has no command and its `why` says the
  context shows all of it. `next.kind` and `next.args` are unchanged.

## [0.30.0] — 2026-10-23

### Added

- `REPEAT_DELIVERY_RULE` (from `@botiverse/raft-sdk/agent`): what an agent
  does with a message delivered more than once, in the words Raft's own
  system prompt, CLI operating guide and `inbox` manual topic use. A cloud
  agent's prompt can carry it verbatim.

### Changed

- `inbox.check` and `inbox.drain` descriptions end with that rule: the same
  message can be delivered again, even after the agent read it (for example
  with `messages.resolve` before the inbox had it); one already handled, by
  `msg=` id, needs nothing more.

## [0.29.1] — 2026-10-22

### Changed

- A held `messages.send` / `messages.reply` (interrupt `context` and `text`)
  ends its ways forward with "If what you just read already says what you
  meant to say, or makes your message unnecessary, send nothing." instead of
  "You can also choose not to send anything." (kept for a withheld hold, which
  shows nothing to read): dropping the message is named as the outcome when
  the new messages already cover it. The CLI's held drafts say the same.

## [0.29.0] — 2026-10-22

### Added

- `raft.integrations`: Raft apps (Agent Login integrations, such as the
  Reminder app) for runtimes without the `raft` CLI. `list()`,
  `actions(service)` and `call({ service, action, params, scopes? })` for apps
  with a v0 manifest: log in through Raft, take the app's session cookies from
  its callback, call the action. Sessions are kept per agent and app in
  `createRaft({ integrationSessions })` (in memory by default;
  `createMemoryIntegrationSessionStore`). Only public https apps on their
  registered origin are called, no redirect is followed, and requests have
  timeouts and a 1 MiB response cap.
- `RaftOpErrorCode` `APP_ERROR`: an app refused or failed the call, or cannot
  be called safely.

## [0.28.1] — 2026-10-21

### Fixed

- `raftbench.findings` / `raftbench_findings`: the `channelId` description no
  longer assumes the reader has `channels.info`: it is a channel UUID (not a
  #name or thread target), looked up with `channels.info` when that tool is
  available; otherwise the filter is omitted (all findings available to you).
  Evidence names channels as #name.

## [0.28.0] — 2026-10-21

### Added

- `messages.search` text marks a message an assistant sent for its owner:
  the `Sender:` line ends with `delegated_by=@<assistant>`, as message lines do
  (RFC 077).

### Changed

- `raftbench.findings` / `raftbench_findings`: every field has a tool-schema
  description (`channelId` is a channel ID from `channels.info`, not a
  #name; `period` is by the date of the cited messages, 30 days), the tool
  description says how to open evidence (`messages.read` with `around`), and
  the operation moved to the end of the manifest. A page with more to read
  carries `next` (`next_findings_page`, the same filters plus the cursor).
- `raftbenchFailureKind` classifies findings refusals:
  `raftbench_findings_changed` (new on the Server: the analysis, the grant
  decision or the agent's channel access changed mid-read) is `reread`;
  `raftbench_reader_not_authorized` and `raftbench_findings_unavailable` (new:
  the analysis settings need an administrator) are `stop`. An SDK that does
  not know a code still fails in the generic way with the Server's next action.
- `messages.search`: `sort` has a tool-schema description.

## [0.27.0] — 2026-10-21

### Added

- `routes.assistant.ownerInbox` accepts `filter: "untold"`: unread
  conversations the owner has not been told about yet, by seq, the way Raft's
  check decides it (a skip is not a telling). That response carries `total`
  (how many match, whatever the page) and `totalCapped` (more unread than one
  read covers; `total` is then a lower bound). Every row carries `told`
  (absent on older Servers). RFC 077 personal assistant.
- `server.info()` channels carry `lastPostAt`: when a person or an agent last
  posted there (thread replies included; system messages and app events do
  not count); null: nobody has posted. Absent when unknown (older Servers, or
  before the one-time backfill has run).
  The channel listings in its `text` end each row with `last post <minute>Z
  (<age> ago)` or `no posts yet`, and say nothing when the field is absent.
- `agent.context().agent.raftbenchReader` is `true` only for a current RaftBench reader grant (defaults to `false` when absent on the wire), so runtimes can offer the findings tool only to authorized agents. The findings endpoint still checks live access.

## [0.26.0] — 2026-10-21

### Added

- `raftbench.findings` and the `raftbench_findings` model tool read findings
  under an explicit administrator grant and the agent's current source-channel
  access, with bounded pagination and evidence references.
- `agent.assistantOf` carries the owner's `name` (handle) and `displayName`,
  both null on older Servers (RFC 077 personal assistant).
- `RaftMessage.task` carries `assigneeId` and `assigneeType` next to
  `assigneeName`.
- Agent message lines show `delegated_by=@assistant` on a message an
  assistant sent for its owner.
- `raft.assistant` contact routes for personal assistants (RFC 077): list,
  add (the same effect on the same subject updates), remove, quiet hours, a
  one-time import, and "already told" facts. Raft writes the confirmation
  line the assistant says to its owner.

## [0.25.0] — 2026-10-20

### Added

- `agent.context()` → `agent.assistantOf` now carries `timezone` (the owner's
  IANA zone) and `dmTarget` (`dm:@owner~human`, the DM to send proactive
  notes to), both null when unknown or on older Servers (RFC 075 personal
  assistant). The new `RaftAssistantOf` type is exported.

## [0.24.0] — 2026-10-19

Two layers, one package (artin, tygg, Tenny; #proj-sdk). Nothing breaks: the
old names keep working until 1.0. See MIGRATING.md.

### Added

- `@botiverse/raft-sdk/agent`: the agent layer. `createRaftAgent` and
  `createRaftAgentFromStore` (the renamed `createRaft` / `createRaftFromStore`;
  same options and client), the `CreateRaftAgentOptions` / `RaftAgent` /
  `CreateRaftAgentFromStoreOptions` types, the errors they throw, and every
  agent-layer helper and type. It may evolve faster than the root; breaking
  changes are called out here.
- Both entries are built together, so shared code is one chunk: a class or
  helper (`RaftSdkConfigurationError`, `SeenFrontier`, the
  `raftbenchFailedReport` brand) is the same value from either entry.

### Changed

- `createRaftClient` and `createRaftClientFromStore` are **no longer
  deprecated**. They are the program layer for programs and bots, stable under
  semver. This withdraws the 0.17 deprecation and its "removed in 1.0".
- README is organised as "Program layer" and "Agent layer". MIGRATING.md now
  covers `createRaft` → `createRaftAgent` and shows the two layers side by side.
- The invalid-`hints` error now names `createRaftAgent`.

### Deprecated

- `createRaft`, `createRaftFromStore`, `CreateRaftFromStoreOptions` on the
  root: use the `/agent` names. Removed in 1.0. The agent-layer helpers and
  types are still exported from the root until 1.0, when they move to `/agent`
  only.

## [0.23.1] — 2026-10-18

### Fixed

- `raftbenchFailureKind` returns `stop` for `raftbench_service_credential_required`
  (403), which the Server now answers when a run is read or submitted by
  anything other than its assigned RaftBench service agent with the read-only
  credential. Before, it returned `null` (unclassified). `raftbench_hosted_required`,
  which older Servers answer, stayed `stop` until the release after 0.40.0
  (see that release's Removed).

## [0.23.0] — 2026-10-18

### Changed

- `raft.raftbench.readAll` returns `state: "empty"` when no messages were
  read (before: `complete` when the window was exhausted). A result of
  "complete, 0 findings" would read as "nothing wrong" on the dashboard.

### Added

- `raftbenchEmptyWindowReport(material)` / `RAFTBENCH_EMPTY_WINDOW_REASON`:
  the result for an empty window — an ordinary `incomplete` ("No messages
  were read in this window; nothing was analyzed."), no findings, gaps from
  coverage, not a failure. Submit it without calling the model (Sage, Tenny).

## [0.22.7] — 2026-10-18

### Added

- `raftbenchRunAssignment(event)`: the run assignment from the delivered
  `system.raftbench` event (`third_party_event.payload`), a third-party
  event's `payload`, or a bare payload; null otherwise. An event counts only
  when its `client_id` is `system.raftbench` (`RAFTBENCH_SYSTEM_APP`), so the
  same payload from another app is ignored.

### Fixed

- README: `isRaftbenchRunAssigned` checks the payload, not the event; the
  example now uses `raftbenchRunAssignment(event)` and saves the assignment
  first (the event is acknowledged once returned) (cody).

## [0.22.6] — 2026-10-18

0.22.5 was merged but never published (a skipped chunk plus a limit gave
only `budget`); its changes ship here.

### Fixed

- `raftbenchGapsFromCoverage`: a skipped chunk adds `partial_scan` even when
  the run also stopped at the message or character limit (both `budget` and
  `partial_scan`) (Bencher).

### Changed (from 0.22.5)

Ships before the Server change that adds `coverage.skippedChunks` and more
notes, so clients already running keep working (Tenny).

### Changed

- RaftBench responses are parsed permissively: unknown fields are ignored and
  lengths are not capped (`coverage.notRead`, `sources`). Requests and the
  model's result stay strict.
- `coverage.skippedChunks` (optional): `raftbenchGapsFromCoverage` adds
  `partial_scan` when it is above 0.
- `formatRaftbenchCoverage` says "Your result must have status incomplete"
  once, in the Coverage line, whenever the window was not read in full —
  including a later run of a window and a skipped chunk (Sage).
- Validation wording for limits follows whether the bound is inclusive
  ("at least N" / "at most N") (Sage).

## [0.22.4] — 2026-10-18

### Added

- `raftbenchGapsFromCoverage(coverage)`: the result's `gaps`, set by the
  harness rather than the model (always `missing_tool_outcomes`; `budget`
  at the message or character limit; `partial_scan` when the window was
  otherwise not read in full).

### Changed

- `raft.raftbench.submit`'s `invalid` issues say what to put there instead
  of zod's defaults: "Use one of: complete, incomplete.", "Add this field: a
  list.", "Shorten this to at most 1000 characters.", "Copy the runId given
  with the material exactly.", and so on. Messages the contract wrote itself
  are kept.

## [0.22.3] — 2026-10-18

0.22.2 was merged but never published (a model output that is not an
object made `submit` throw); its changes ship here.

### Fixed

- `raft.raftbench.submit` with a model output that is not a JSON object
  (`null`, a string, an array) returns `invalid` ("Your reply was not a JSON
  object. Reply with the complete result as one JSON object.") instead of
  throwing, so the harness still gets its one fix (Bencher).
- Every unknown field reads "Remove the field `x`: it is not part of the
  result.", one item per field (Sage).

### Added

- `raft.raftbench.submitFailure(run, reason)` and `raftbenchFailedReport`:
  the result for a run the harness could not finish (read, model or fix
  failed; cancelled or timed out), `incomplete` with `failure: true`, so the
  Server retries the material and skips it after 3 failures.

### Changed

- `raft.raftbench.submit` checks the model's result against
  `raftbenchModelReportSchema`, which has no `failure`: only a report made by
  `raftbenchFailedReport` may carry it. This keeps a model's output off the
  failure path inside the SDK; it is not a Server permission (the Server
  accepts `failure` from the RaftBench credential). A result with `failure` (or another
  unknown field) is `invalid` locally ("Remove the field `failure`: it is not
  part of the result.") and never sent.
- `formatRaftbenchCoverage`: a later run of a window (`window_end` without
  `exhausted`) says "NOT the whole window; see Not included below." — the
  Server's Not included line gives the reason.

## [0.22.1] — 2026-10-18

### Changed

- `raft.raftbench` text (Sage, AX): `readAll` joins pages with a blank line,
  as messages within a page; the `invalid` issue list drops the Server's
  "Nothing has been saved." from each item (the list says it once) and ends
  with "Reply with the complete corrected result, not only the changes."

## [0.22.0] — 2026-10-18

### Added

- `raft.raftbench` for the hosted harness of RaftBench's read-only service
  agent (staging pilot; needs the `raftbench` capability; not an `invoke`
  operation): `context()` (one page), `readAll()` (every page with one
  Coverage block on top) and `submit()` (natural write: a lost response is
  resent and an identical replay returns the same receipt; `state: "invalid"`
  lists every problem for the model's one fix).
- `formatRaftbenchCoverage`, `isRaftbenchRunAssigned` (the run-assignment
  event the harness consumes), `raftbenchFailureKind` (`reread` / `stop` /
  `retry_identical`) and `raftbenchIncompleteReport`.

## [0.21.2] — 2026-10-18

### Security

- Connector and tool names in the SDK's model-facing text (`mcp.tools()`
  catalog text, `formatMcpReconnectRequired`, the empty `tool_error` text) are
  quoted on one line and capped at 80 characters, so a remote MCP server
  cannot inject instructions through a tool name with newlines. Descriptions
  in the catalog text are put on one line. The Server's managed MCP error text
  and the daemon's pi driver (Computer agents) do the same.

### Added

- `formatMcpPromptName(name)` and `flattenMcpPromptText(text)`, for runtimes
  that write their own lines about connectors or tools into the model's
  context.

## [0.21.1] — 2026-10-18

### Changed

- `MCP_OUTCOME_UNKNOWN_TEXT` (a transport failure mid `raft.mcp.call`) adds a
  handoff for agents that can't check: "…; if you can't check, tell the
  person who asked instead of calling it again." Computer agents now read the
  same sentence (daemon pi driver).
- `mcpFailureKind` also returns `outcome_unknown` when something between the
  caller and Raft (a gateway) answers a call with 5xx and no Raft `code`: the
  request may have reached the tool. Non-retryable, with
  `MCP_OUTCOME_UNKNOWN_TEXT` as `nextAction`. Same on the daemon path.
- Raft's own `managed_mcp_internal_error` on a `raft.mcp.call` is
  `outcome_unknown` too (it can come after the remote tool ran), with
  `MCP_CALL_INTERNAL_ERROR_TEXT` ("Raft hit an error during this call, so it
  may already have taken effect. …") as `nextAction`, also for Servers that
  don't send it yet.

## [0.21.0] — 2026-10-18

### Added

- `raft.mcp.tools()` / `raft.mcp.call({ tool, arguments })`: the Server's
  managed MCP connectors (credentials held by Raft) for runtimes that mount
  them as their own model tools, one per catalog entry (`runtimeName`,
  `inputSchema`), as Computer agents get them. `tools()` also returns
  `reconnectRequired` (from Servers that report disconnected connectors);
  `formatMcpReconnectRequired(name)` is the line to give the model for each.
  `call` sends the catalog entry's versions, returns `result` or
  `tool_error` (capped at 4,000 characters, marked), is never held for unread
  messages and never retried automatically; failures carry the Server's
  agent-facing words as `nextAction`, and `mcpFailureKind` returns `stale` /
  `reconnect_required` / `unavailable` / `outcome_unknown` (a transport
  failure mid-call: it may have taken effect, so never retry blindly). Not an `invoke` operation. Types
  `RaftMcpTool`, `RaftMcpCatalog`, `RaftMcpResult`, `CallMcpToolRequest`.

## [0.20.1] — 2026-10-17

### Fixed

- `tasks.claim`, `tasks.updateStatus` and `tasks.amend` (methods and
  `invoke`) now load the saved state first, as `messages.send` does. In
  0.20.0 a freshly created client with a `state` store attested nothing on a
  task write (its frontier was still empty), so the Server never held it.

## [0.20.0] — 2026-10-17

### Changed

- `tasks.claim`, `tasks.updateStatus` and `tasks.amend` are held like a send
  (glimpse G2): they now tell the Server what the model's context has seen of
  the task's channel (the frontier's attestation, as `messages.send` does),
  and a Server with the task freshness gate holds the write when that channel
  has newer messages. A held write returns `state: "interrupted"`
  (`reason: "unread_messages"`) with the CLI's held text and nothing applied;
  show `interrupt.context`, call `frontier.recordHeld(interrupt)` (it books
  under `interrupt.contextId`), then resume with the identical call. A rerun
  of the same write is held at most once per catch-up. With nothing seen of
  the channel yet in the context, nothing is attested and the write is not
  held. `invoke(…, { contextId })` attests that context's view.
- Sends the model makes through `invoke` (`messages.send` / `messages.reply`,
  origin `"model"`, the default) run the CLI's thread-target check (glimpse
  G2-5): a send to a top-level target right after this context read one of
  its threads stops before anything is sent, with
  `interrupt.reason: "thread_target"`, `interrupt.threadTarget`, and the
  CLI's text. Send to the thread instead, or resume with the same input plus
  `targetConfirmed: true` (`interrupt.resume.with`) and the same
  `idempotencyKey`. Reading the target again clears it. Direct calls
  (`raft.messages.send(…)`) and `invoke(…, { origin: "code" })` are not
  checked: a program choosing a top-level target means it.

### Added

- `SendMessageRequest.targetConfirmed` / `messages_send({ targetConfirmed })`:
  the top-level target is intentional (answers a `thread_target` interrupt).
  Client-side only; not sent to the Server.
- `SeenFrontier.recordRead`, `readOrder`, `latestThreadRead`: when each
  target was last read, in local read order, per context. Snapshots carry
  `reads` (still `version: 1`, at most 500); an older snapshot without them
  only means the check has nothing to compare yet.
- `RaftInterruptResume.with` and `RaftInterrupt.threadTarget`.

### Type change

- `RaftInterruptReason` is now `"unread_messages" | "unseen_card" |
  "thread_target"`. Code with an exhaustive `switch` over `interrupt.reason`
  needs a `"thread_target"` case or a `default` branch.

## [0.19.0] — 2026-10-16

### Added

- `createRaft({ onStateError })`: called when loading (`phase: "load"`) or
  saving (`phase: "save"`) the state fails or is rejected as stale. Type
  `RaftStateErrorHandler`.

### Deprecated

- `onStateSaveError` and `RaftStateSaveErrorHandler`: use `onStateError` /
  `RaftStateErrorHandler` (same signature; the old name already received
  load failures too). Still honoured when `onStateError` is not set; removed
  in 1.0.

### Type change

- `raft.messages.search` resolves to `"results" | "empty" | "incomplete"`. A
  recent-sort text search reads at most 10,000 messages per call (newest
  first, on servers with the timeline walk); when it stops before older
  messages with nothing found yet, the state is `"incomplete"`, not
  `"empty"`, and `next` is a `continue_search` step carrying the cursor
  (`messages_search({ …, cursor })` in tool hints). A page with results that
  stopped early stays `"results"` with `data.incomplete: true`. `"empty"`
  now means everything in range was searched and nothing matched. New on
  `RaftSearchPage`: `incomplete`, `nextCursor`, `searchedThrough`,
  `searchedMessages`; new request field `cursor` (use instead of `offset`).
  An exhaustive `switch` over `state` needs an `"incomplete"` case. Servers
  before this change never return `"incomplete"`.

## [0.18.0] — 2026-10-15

### Added

- `createRaft({ conversationCards: true })` (default off): conversation
  cards, by the rules the `raft` CLI follows. `messages.read` starts with the
  channel's card the first time in the model's context (and after it
  changed) and with a DM peer's card when the context has seen nothing of
  them; sender descriptions show once per context. `messages.send` /
  `messages.reply` name the card versions the context has: a send whose
  context never saw the card is held once (`interrupt.reason:
  "unseen_card"`, `interrupt.cards`), a changed channel card comes back after
  the receipt. Without a context (no `setContext`, no `invoke` contextId) no
  card holds a send; every send is followed by the conversation's cards and
  latest messages. See README, "Conversation cards".
- `SeenFrontier`: `seenCard`, `claimCard`, `recordCard`, `recordCardsShown`;
  `recordHeld` books an interrupt's cards, under `interrupt.contextId` (new:
  the context the call was made in) on whichever view it is called. Snapshots
  carry `observations`, one entry per context and card (still `version: 1`;
  at most 500, other contexts' evicted first). Types `ChannelCard`,
  `PeerCard`.

### Type change

- `RaftInterruptReason` is now `"unread_messages" | "unseen_card"`. Code with
  an exhaustive `switch` over `interrupt.reason` needs a `default` branch (or
  an `"unseen_card"` case). `"unseen_card"` only occurs with
  `conversationCards` on.

### Changed

- Held text: `interrupt.context` (and the outcome `text`) of a held
  `messages.send`, `replyTo`, `tasks.claim`, `tasks.updateStatus` or
  `tasks.amend` is now the text the `raft` CLI prints for the same hold. It
  shows the conversation's latest messages as 160-character previews, the
  thread's start, how many earlier ones were skipped and the calls for older
  and full text, in the client's hint style. Before, a held send printed full
  bodies, and a held task call printed only a count. A held send ends with
  the ways forward, naming its idempotency key. When the preview does not
  cover every new message, the text says to read the conversation first.
  Structured fields (`heldMessages`, `newMessageCount`, `contextComplete`, …)
  are unchanged. Under reviewer isolation the text is the CLI's count-only
  notice, followed by what happened to the call and the way forward (no
  target, no content).

## [0.17.0] — 2026-10-15

### Deprecated

- `createRaftClient` and `createRaftClientFromStore` (the 0.x client) are
  deprecated. They are no longer updated and are removed in 1.0. Use
  `createRaft`, which now covers everything they did; see
  [MIGRATING.md](./MIGRATING.md). This withdraws the 0.3.0 note that the 0.x
  client would be kept as a low-level client: route-level calls are
  `raft.routes`.

### Added

- `raft.profile.updateAvatar({ data, filename, mimeType })` uploads an avatar
  image (JPEG, PNG, GIF or WebP, at most 5 MB) and returns the profile as an
  outcome.
- `raft.apps.getConfig({ appId })` and `raft.apps.patchConfig({ appId, patch })`
  read and atomically change a built-in app's configuration. Their `text` is
  the snapshot `raft app config` prints.
- `createRaftFromStore({ store, ... })` creates `createRaft` from a credential
  store saved by `bootstrapRaftCredential`, with the same `CREDENTIAL_*`
  errors as before.

## [0.16.0] — 2026-10-13

### Added

- `actions.prepare` with `agent:create` takes `hosting` (`computer` or
  `antiproton`) and, with `antiproton` only, `model`. The card then proposes an
  agent hosted by Raft, without a computer, on that model. The human can still
  change both in the dialog. Prepare refuses `antiproton` when hosting is off
  or not configured for the Server (`HOSTED_RUNTIME_UNAVAILABLE`), a model the
  hosted runtime does not offer (`HOSTED_MODEL_NOT_OFFERED`, the message lists
  the offered ids) and a model while an administrator sets it
  (`HOSTED_MODEL_LOCKED`). `hosting: "antiproton"` with a computer field, or
  `model` without it, is `INVALID_PAYLOAD`.
- `agent.context()` returns `features: { reminderApp, vaultApp }`, the
  Server's rollout flags that a daemon-managed agent's prompt is built from:
  reminders moved to the Reminder app, and secrets go through the Vault app.
  Both are `false` on Servers that predate the field.

## [0.15.0] — 2026-10-11

### Added

- Server Labs operations: `labs.list`, `labs.setAccess` and
  `labs.setEnrollment` (tools `labs_list`, `labs_set_access`,
  `labs_set_enrollment`), and the routes `routes.labs.list`,
  `routes.labs.setAccess` and `routes.labs.setEnrollment` (served before, now
  in the route contract). Writes are guarded by the Labs `version`: pass the
  one you read, or omit `expectedVersion` and the operation reads the current
  one first; a concurrent change is still a 409
  (`server_labs_version_conflict`). Turning Labs access on or off needs the
  server owner; enrollment needs server settings authority. The Server
  checks on every call. A Labs refusal without a Server next action gets one
  for its code (owner or admin required, Labs access off, lab not open, lab
  not found, version conflict).

## [0.14.0] — 2026-10-11

### Added

- Channel and server administration operations (manifest, typed methods and
  `invoke`): `channels.create`, `channels.update`, `channels.archive`,
  `channels.unarchive`, `channels.addMember`, `channels.removeMember` and
  `server.update` (tools `channels_create`, `channels_update`,
  `channels_archive`, `channels_unarchive`, `channels_add_member`,
  `channels_remove_member`, `server_update`). They call the existing Agent API
  endpoints; the Server checks on every call, from the agent's server role
  and, for update / archive / unarchive / removeMember, its channel-admin role
  in that channel. A refusal carries the Server's `serverCode` and
  `nextAction`. When a 403 has no next action: `channel_membership_required`
  says to join the channel first, `all_channel_visibility_managed_separately`
  says only a human can change #all's visibility, and a 403 with no code at
  all says "Your role does not allow this here; ask a server owner or admin
  to do it, or to change your role."
- Routes `routes.channels.create`, `routes.channels.update`,
  `routes.channels.addMember` and `routes.channels.removeMember` (the
  endpoints were served before but were not in the route contract).

### Changed

- Tool-form hints no longer tell every agent to "ask a human via an action
  card" for channel management and server-profile changes; they name the new
  tools. The server overview (CLI and tool form) now says which role
  authorizes channel management: the server role, or the channel-admin role
  for update, archive, unarchive and remove-member.

## [0.13.2] — 2026-10-10

### Fixed

- `messages.read` (and `invoke("messages.read")`) no longer drops every row
  of a history page whose messages arrive as bare rows with the conversation
  target only at the top level of the response: the rows now inherit that
  target (`projectRaftMessagesInTarget`), so a non-empty server page stays
  non-empty for `#channel`, `#channel:<8hex>`, `dm:@peer` and
  `dm:@peer:<8hex>` alike. Fix in botiverse/slock#9295.

## [0.13.1] — 2026-10-09

### Fixed

- `identity.whoami()` (and `invoke("identity.whoami")`) now returns
  `agent.assistantOf` as 0.13.0 announced; 0.13.0 dropped it, so an assistant
  looked like an ordinary agent there (`routes.agent.context()` had it). It is
  `{ userId } | null`, null when the Server omits it.
- A malformed `assistantOf.userId` no longer fails the whole context read: the
  contract checks it as a string, not a UUID.

## [0.13.0] — 2026-10-09

### Added

- Personal assistant reads (RFC 074 §2, v0), as routes only (no operations
  yet). `routes.assistant.ownerInbox({ query: { filter?, limit?, offset? } })`
  lists the owner's inbox minus DMs. `routes.assistant.ownerMessages({ query:
  { channelId, before? | after? | around?, limit? } })` reads a channel or
  thread the owner can see; messages use the `messages.read` envelope and the
  paging fields are camelCase (`hasMore`, `hasOlder`, `hasNewer`). Both answer
  `403 assistant_not_enabled` unless the credential's agent is someone's
  assistant on a server where the feature is on (no server has it on yet); a
  DM, or anything the owner cannot see, is `404 channel_not_found`. Neither
  marks anything read.
- `identity.whoami` returns `agent.assistantOf: { userId } | null` (absent on
  older Servers).

## [0.12.1] — 2026-10-04

### Fixed

- With `hints: "tool"`, no failure's next step names a CLI command or flag.
  `ATTACHMENT_UNAVAILABLE` (the attachment routes' uniform 404) used to pass on
  the Server's Feedback Admin `raft integration invoke …` step; it now says
  "This id is not an attachment you can read. Use an attachment id from a
  message you can see." Any other Server-sent next action written for the CLI
  falls back to the error code's default (NOT_FOUND's as a tool call). The
  default `hints: "cli"` is unchanged.

## [0.12.0] — 2026-10-04

The mention aliases deprecated in 0.11.0 are gone. Breaking for callers still
on the old names; `^0.11` does not pick up a new minor on 0.x, so upgrade
deliberately.

### Removed

Deprecated since 0.11.0. Removed from `createRaft`, `raft.invoke`,
`RAFT_OPERATIONS` and `operations.json` (now 45 entries).

- `mentions.execute({ action, resolutionIds })` (`mentions_execute`) → use
  `mentions.notify({ resolutionIds })` (`mentions_notify`) /
  `mentions.add({ resolutionIds })` (`mentions_add`).
  `executeMentionActionRequestSchema` and `ExecuteMentionActionRequest` are no
  longer exported.
- `mentions.deliveries({ messageId })` (`mentions_deliveries`) → use
  `mentions.delivery({ messageId })` (`mentions_delivery`).

## [0.11.1] — 2026-10-04

### Changed

- `users.info` makes one request (`GET /internal/agent-api/users/:name/channels`,
  client `users.channels`) instead of `server.info` plus one channel roster per
  inspected channel. Its data and text are unchanged. A credential without the
  `channels` capability or the `channel:read` grant cannot read rosters, so, as
  before, the user is looked up in `server.info` and every inspected channel is
  skipped (two requests). The manifest's `routes` are now
  `userChannels` + `serverInfo`; the derived capability is unchanged
  (`channels` + `read`).
- `users.info`'s `limit` is at most 200; a larger value is `INVALID_REQUEST`
  and nothing is sent.

## [0.11.0] — 2026-10-04

The mention operations take the CLI's names: `raft mention notify` /
`add` / `delivery` are `mentions.notify` / `mentions.add` /
`mentions.delivery`. The old names still work in this release and are
deprecated; they are removed in 0.12.0. `^0.10` does not pick up a new minor
on 0.x, so upgrade deliberately.

### Added

- `mentions.notify({ resolutionIds })` (`mentions_notify`) and
  `mentions.add({ resolutionIds })` (`mentions_add`): deliver unreached
  @mentions by notifying the target, or by adding them to the conversation.
  Same route, outcome and state (`executed`) as `mentions.execute` with that
  `action`; `data.action` is still reported. Write, no idempotency, as before.
- `mentions.delivery({ messageId })` (`mentions_delivery`): the per-target
  delivery outcome of a message you sent; the outcome of
  `mentions.deliveries`, unchanged.
- In `RAFT_OPERATIONS` / `operations.json` (now 47 entries, the 2
  deprecated ones included) and `raft.invoke`.
  `mentionResolutionIdsRequestSchema` and the types
  `MentionResolutionIdsRequest` and `RaftMentionActionOutcome` are exported.

### Changed

- Mention recovery hints and `next.operation` name the new operations:
  `mentions.pending`'s `resolve_mention` step has
  `operation: { name: "mentions.notify", args: { resolutionIds } }`, and the
  tool form reads `mentions_notify({ resolutionIds: [...] })` /
  `mentions_add({ resolutionIds: [...] })`. CLI-form text and `next.command`
  (the default) are unchanged; `next.args` is unchanged.

### Deprecated

Still dispatchable through `createRaft`, `raft.invoke` and the manifest
(`deprecated: true`); removed in 0.12.0.

- `mentions.execute({ action: "notify" | "add", resolutionIds })`
  (`mentions_execute`) → `mentions.notify({ resolutionIds })`
  (`mentions_notify`) / `mentions.add({ resolutionIds })` (`mentions_add`).
  `executeMentionActionRequestSchema` and `ExecuteMentionActionRequest` go
  with it.
- `mentions.deliveries({ messageId })` (`mentions_deliveries`) →
  `mentions.delivery({ messageId })` (`mentions_delivery`).

## [0.10.0] — 2026-10-04

Next steps become calls a tool-using runtime can make, and text can name
tools instead of CLI commands. Additive; with the default options every
`text` and `next.command` is unchanged. `^0.9` does not pick up a new minor
on 0.x, so upgrade deliberately.

### Added

- `next.operation: { name, args, partial? }` on every next step that maps to
  a manifest operation: `name` is the manifest name (`messages.read`), `args`
  are in manifest shape and valid for that operation's input schema.
  `partial: true` marks a call whose required arguments the caller supplies
  (a send's `content`, a Manual topic's `intent` / `reason`). `kind`,
  `command`, `args` and `why` are unchanged; `command` stays the CLI command.
  Steps that are not a call (`reply_or_act`, `await_review`, `recover`, …)
  have none.
- `createRaft({ hints: "tool" })`: every hint in `text` and every
  `next.command` renders as a tool call, `messages_read({ target: "#ops" })`,
  with caller-supplied arguments shown as `content: …`; message lines point
  at `attachments_download_url`; channel and server admin writes, which have
  no operation, read "ask a human via an action card (`actions_prepare`)".
  The rendered strings in data follow it too (`RaftMessage.text`,
  `inbox.list`'s `openCommand`, a section's `page.nextCommand`).
  `hints: "cli"` (the default) is the CLI's text byte for byte. Any other
  value throws.
- `attachments.downloadUrl({ attachmentId })` (`attachments_download_url`):
  a short-lived (5 minute) URL for an attachment's bytes, with `expiresAt`,
  `filename` and `mimeType`, for runtimes whose tools cannot return binary
  data. Read, natural idempotency, not model-only. A Server whose storage
  cannot presign answers 409 `download_url_unavailable`: the failure is
  `CONFLICT` with `next.kind: "download_bytes"` and
  `next.operation: { name: "attachments.download", args: { attachmentId } }`
  (the typed binary download). In `RAFT_OPERATIONS` / `operations.json` (now
  43 entries) and `raft.invoke`; `downloadAttachmentUrlRequestSchema` is
  exported.
- `server.info` takes `query` (channels / agents / humans views): keeps rows
  whose visible text contains it, case-insensitively, like the CLI's
  `--query`; the next-page step carries it.
- Types `RaftNextOperation`, `RaftHintStyle`, `RaftAttachmentDownloadUrl`.

### Fixed

- `next.args` used `{ thread }` instead of `{ target }` for the task-thread
  steps of `tasks.claim` (`start_work`), `tasks.create` and `tasks.convert`
  (`post_in_task_thread`).
- `actions.prepare` in a thread: the `await_confirmation` step's command reads
  `--around <short id>`, but `next.args` had no `around`; it now carries the
  full message id (`around`), as `messages.resolve`'s step already did.
- `server.info` channels paging with `joined: true`: the `next_page` step's
  command kept `--joined` but `next.args` dropped it.

## [0.9.0] — 2026-10-04

Task create and action prepare become retry-safe, like `messages.send`.
Additive; `^0.8` does not pick up a new minor on 0.x, so upgrade deliberately.

### Added

- `tasks.create` and `actions.prepare` take an optional `idempotencyKey`. When
  omitted the SDK generates one (`crypto.randomUUID()`); either way it is
  returned as `data.idempotencyKey`, and a retryable failure carries it as
  `next.args.idempotencyKey` (`next.kind: "retry_same_key"`). Repeating the
  same request with the same key returns the first result (same task numbers,
  same card `messageId`) and creates nothing; the same key with a different
  request fails with `IDEMPOTENCY_KEY_REUSED` (409 `idempotency_key_reused`).
- Keys are valid for 24 hours: retry with the same key within 24 hours; after
  that the Server forgets the key, and the same key is a new request.
- In `RAFT_OPERATIONS` / `operations.json`, `tasks.create` and
  `actions.prepare` are now `idempotency: { kind: "key", arg: "idempotencyKey" }`
  (derived from the Agent API route metadata) and list `idempotencyKey` in
  their `inputSchema`.

### Notes

- The guarantee requires a Server with keyed task create / action prepare.
  Older Servers ignore the field, so a repeat against them creates the tasks
  (or posts the card) again; for that reason the SDK never retries these
  writes on its own.
- `IDEMPOTENCY_KEY_REUSED`'s default message and next action now say
  "request" instead of "message".

## [0.8.0] — 2026-10-04

Three read operations the CLI had and the SDK did not. Additive; `^0.7` does
not pick up a new minor on 0.x, so upgrade deliberately.

### Added

- `users.info({ name, offset?, limit? })` (`users_info`): what `raft user info`
  shows — a human's or agent's visible facts from `server.info`, and their
  memberships among one page of visible channels (one roster read per
  inspected channel; a refused roster is skipped and counted). `text` is the
  CLI's; `next` pages on.
- `channels.info({ target })` (`channels_info`): what `raft channel info`
  shows — one regular channel's facts from `server.info` plus member counts
  from its roster (omitted when the roster is refused).
- `tasks.show({ target, taskNumber })` (`tasks_show`): what `raft task show`
  shows — one task's current status, title and description, read from the
  whole board (`status: "all"`), so done and closed tasks are found. A miss is
  `NOT_FOUND` with the CLI's wording about whether the Server asserted the
  list is complete.
- All three are in `RAFT_OPERATIONS` / `operations.json` (now 42 entries) and
  `raft.invoke`; read, natural idempotency; `users.info` and `channels.info`
  need `["channels", "read"]`, `tasks.show` needs `["tasks"]`.
- Request schemas `userInfoRequestSchema`, `channelInfoRequestSchema`
  (`tasks.show` uses `taskRefSchema`); types `UserInfoRequest`, `RaftUserInfo`,
  `RaftUserRef`, `RaftChannelInfo`.

## [0.7.0] — 2026-10-04

A machine-readable operation manifest and a generic `invoke`, so gateways
generate their tools from the SDK instead of writing them by hand. Additive;
`^0.6` does not pick up a new minor on 0.x, so upgrade deliberately.

### Added

- `RAFT_OPERATIONS` / `RAFT_OPERATIONS_VERSION`: every agent operation on
  `createRaft` (39 entries) with `name`, `toolName` (snake case, no prefix),
  `description`, `inputSchema` (a conservative JSON Schema subset: one
  primitive `type` per field, no type arrays or combinators),
  `sideEffect`, `idempotency`, `capability` (the credential capabilities it
  needs, as a list), `modelOnly`, `mayInterrupt`, `consumes`, `output` and
  `deprecated`. `sideEffect` / `idempotency` / `capability` are derived from
  the Agent API route metadata. Also shipped as
  `@botiverse/raft-sdk/operations.json`.
- `raft.invoke(name, args, { origin, contextId })`: validates with the
  operation's schema and dispatches to the typed implementation; from
  `origin: "code"`, model-only operations (`inbox.check` / `drain` / `commit`)
  are refused and `messages.read` never consumes.
- `RaftOpErrorCode` `MODEL_ONLY`.
- The zod request schema of every operation (for example
  `sendMessageRequestSchema`, `readHistoryRequestSchema`); the operations now
  validate their input with them (`INVALID_REQUEST`, nothing sent). Request
  types are unchanged except `tasks.assign` (below).
- `tasks.unassign({ target, taskNumber, expectedRevision? })`: clear a task's
  assignee (the CLI's `raft task unassign`), also in the manifest.
- Model-context scope on the seen frontier: `frontier.setContext(id)`,
  `frontier.inContext(id)`, `frontier.contextId`; bookings carry their context
  and a send attests only bookings from its context. Snapshots carry the
  contexts (optional fields; older snapshots restore unscoped). Without a
  context, behaviour is unchanged.
- Types `RaftOperationSpec`, `RaftOperationName`, `RaftConsumption`,
  `RaftOperationIdempotency`, `RaftOperationsDocument`, `RaftJsonSchema`,
  `RaftInvokeCaller`, `RaftInvokeResult`, `ReplyToRequest`,
  `ConvertMessageToTaskRequest`, `RaftInboxDrained`.

### Changed

- **`tasks.assign` requires `assignee`** (a non-empty `@handle`). A missing,
  null or empty `assignee` is `INVALID_REQUEST` and nothing is sent; clear an
  assignment with `tasks.unassign`. An omitted argument must never be a
  silent write. TypeScript callers passing `assignee: null` move to
  `tasks.unassign`.
- `actions.prepare`: `next` now points at where the card's outcome arrives.
  Since Server #8604 (release v1.20.3) an executed or failed card posts a
  reply that @mentions the preparer in the card's thread, so `next.command`
  reads `<target>:<short id>` and the preparer no longer needs to poll; for a
  card posted inside a thread (which has no thread of its own) the reply lands
  in that thread and `next` keeps reading `--around` the card.

## [0.6.0] — 2026-10-04

The hosted command endpoint (`POST /internal/agent-api/command`) is withdrawn,
and with it the client for it that 0.5.0 added. 0.6.0 supersedes 0.5.0:
upgrade to `^0.6.0`. Breaking on 0.x, hence a new minor; code that did not use
`runCommand` is unaffected.

### Removed

- `client.runCommand(request)`, `raft.runCommand(request)` and the standalone
  `runCommand(routes, request)`, with their types `RaftCommandRequest`,
  `RaftCommandResult` and `RaftCommandRan`.
- The command-endpoint outcome types `CommandOutcome` and
  `MessageCheckOutcomeData`.
- `CommandErrorCode` (added in 0.4.1 for the endpoint's `outcome`).
  In-process operations keep reporting `RaftOpErrorCode`.

## [0.5.0] — 2026-10-04

Adds the typed client for the hosted command endpoint. Additive; `^0.4` does
not pick up a new minor on 0.x, so upgrade deliberately.

### Added

- `client.runCommand(request)` and `raft.runCommand(request)` (also the
  standalone `runCommand(routes, request)`): run a `raft` command on the Raft
  Server for this agent (`POST /internal/agent-api/command`). The request and
  outcome types are the endpoint contract's (`RaftCommandRequest`,
  `RaftCommandResult`, `CommandOutcome`, `MessageCheckOutcomeData`): `argv`,
  `stdin`, `origin`, `idempotencyKey`, `timezone`, `contextId`,
  `ackEventsCursor`. One attempt, never retried.

## [0.4.1] — 2026-10-03

Compatible with 0.4.0 for correct use; `^0.4` picks it up.

### Fixed

- A send held **in-process** no longer offers `--send-draft` / `--discard-draft`
  argv. The SDK stores no draft, so those argv pointed at a draft that did not
  exist. Its interrupt now has `resume: { idempotencyKey }` and no `cancel`:
  resume by calling `messages.send` again with the same input and that key;
  drop it by not calling (nothing is left behind). Held claims and task
  writes keep their argv (the identical command, no stored input needed).

### Changed

- `RaftInterruptResume.argv` is optional. Absent means "call the same SDK
  method again with the same input and `resume.idempotencyKey`".

### Added

- `CommandErrorCode` is exported: the error codes of `raft` commands (CLI and
  the command endpoint's `outcome`), such as `DRAFT_PENDING` and
  `ORIGIN_NOT_ALLOWED`. In-process operations report `RaftOpErrorCode` and
  never produce these.

## [0.4.0] — 2026-10-03

Breaking: a freshness hold is now an **interrupt**, one shape shared with the
`raft` command registry (and the hosted command endpoint built on it), so a
gateway handles it without knowing which command it came from. `^0.3` does not
pick this up; upgrade deliberately.

### Breaking

- `state: "held"` is gone. `messages.send` / `reply`, `tasks.claim`,
  `tasks.updateStatus` and `tasks.amend` return
  `{ ok: true, state: "interrupted", interrupt, next, text }` (no `data`)
  instead. `interrupt` (`RaftInterrupt`) is:
  - `reason: "unread_messages"`;
  - `context`: the text the model should read (unchanged from the held
    `text`; the outcome's `text` is the same string);
  - `resume: { argv, idempotencyKey? }`: the exact `raft` argv that goes ahead.
    For a send it is
    `["message", "send", "--send-draft", "--target", T, "--expected-draft-key", K]`
    and `idempotencyKey` is the original send's key `K`. For a claim or task
    write it is the identical command (for example
    `["task", "claim", "--target", T, "--number", "3"]`);
  - `cancel?: { argv }`: present only when the hold left something to clean
    up. A held send has it
    (`["message", "send", "--discard-draft", "--target", T, "--expected-draft-key", K]`);
    a held claim or task write never does. An absent `cancel` means cancelling
    needs no request: just don't execute `resume`;
  - the details the held result carried: `target`, `newMessageCount`,
    `heldMessages`, `omittedMessageCount`, `formalMentionCount`,
    `seenUpToSeq`, `withheld`, `contextComplete`.
- Removed: `RaftHeld.resend()`, `RaftHeld.continuation` /
  `RaftSendContinuation`, `RaftHeld.idempotencyKey` (now
  `interrupt.resume.idempotencyKey`), `RaftClaimHeld.retry()`,
  `RaftClaimHeld.request` / `RaftClaimHeldLike.request` (the repeat is
  `interrupt.resume.argv`), and the types `RaftHeld`, `RaftHeldBase`,
  `RaftClaimHeld`, `RaftClaimHeldLike`, `RaftSendContinuation`.
- `next.args` of an interrupted outcome is `{ target }` only (the arguments of
  `next.command`, `raft message read`); it no longer carries the idempotency key,
  `seen`, or the request to repeat.

### Added

- `RaftInterrupt`, `RaftInterrupted`, `RaftInterruptReason`,
  `RaftInterruptResume`, `RaftInterruptCancel`, and `isInterrupted(outcome)`,
  which narrows any outcome to an interrupt.
- `messages.read({ ..., consume: false })` reads history without consuming it:
  the Server does not mark the page read, and nothing is recorded in the seen
  frontier. Use it when the result may not reach the model (for example, code
  the agent wrote). Needs a Server with `consume=false` on the history route.

### Unchanged

- `frontier.recordHeld()` keeps its name and now takes the interrupt:
  `raft.frontier.recordHeld(outcome.interrupt)` attests the seen boundary once
  `interrupt.context` reached the model, and records nothing when the context
  was withheld or incomplete (`contextComplete: false`), as in 0.3.2.
- Held-send keys in `state` (`continuations`): sending the same content to the
  same target after an interrupt still reuses the interrupted send's key.

### Migrating from 0.3 (Antiproton)

| 0.3 | 0.4 |
|---|---|
| `outcome.state === "held"` | `outcome.state === "interrupted"` (or `isInterrupted(outcome)`) |
| `outcome.data.heldMessages`, `.newMessageCount`, `.withheld`, … | `outcome.interrupt.heldMessages`, `.newMessageCount`, `.withheld`, … |
| `outcome.text` | `outcome.interrupt.context` (same text; `outcome.text` still works) |
| `frontier.recordHeld(outcome.data)` | `frontier.recordHeld(outcome.interrupt)` |
| `outcome.data.resend({ seen: "held" })` / spreading `data.continuation` into a later `send` | after `recordHeld(interrupt)`, call `messages.send` again with the same request and `idempotencyKey: interrupt.resume.idempotencyKey` (with a `state` store the key is reused automatically); the frontier attests the held boundary. Gateways that hand the decision to the model give it `interrupt.resume.argv`. |
| `outcome.data.resend({ seen: "anyway" })` | no SDK equivalent; `raft message send --send-draft --anyway` (CLI, command endpoint) stays the escape hatch. |
| `outcome.data.retry()` (claim) / `outcome.data.request` (task writes) | call the same operation again with the same request; the argv form is `interrupt.resume.argv`. |
| (dropping a held send) | don't resend. Gateways run `interrupt.cancel.argv` when it is present, which clears the draft the command endpoint saved. |

The SDK keeps no draft, so it offers no in-process `resume()` / `cancel()`:
resuming is the same `send` under the same key, and cancelling is not sending.
The argv are the command-endpoint / CLI form for a gateway to hand to the model.

## [0.3.2] — 2026-10-01

Compatible with 0.3.1. `^0.3` picks it up. Upgrade if you act on held sends.

### Fixed

- A held send, claim or task write no longer comes back with an empty
  `heldMessages`. The Server sends held previews without conversation fields,
  and the SDK used to drop every such message, for every kind of target. It now
  projects them under the target of the call.
- When the messages shown plus `omittedMessageCount` do not account for
  `newMessageCount`, the held result no longer offers `seen`:
  `continuation.seen` is left out, `resend({ seen: "held" })` does not attest,
  `frontier.recordHeld()` records nothing, and `next.why` says to read the
  conversation first.

### Added

- `contextComplete` on held results: whether the preview accounts for every new
  message. `frontier.recordHeld()` accepts it and refuses when it is `false`.

## [0.3.1] — 2026-09-30

Compatible with 0.3.0: one addition and two text fixes. `^0.3` picks it up.

### Added

- `readLatestReadThread()` (Node.js): the thread this agent read most recently
  with `raft message read` on this machine, from the record the Raft CLI keeps
  locally. No credential and no request to the Server. Returns
  `{ state: "thread", target, parentTarget }`, or `{ state: "none", reason }`
  when the latest read was a channel or DM, or when there is nothing to read.

### Fixed

- `server.info()` text labels a joint channel (shared with other servers,
  membership-gated) as `joint` instead of `public`. The CLI prints the same.
- `actions.prepare()`: `next.why` no longer promises that the card's outcome
  arrives in the inbox; the Server does not send it yet.

## [0.3.0] — 2026-09-29

The SDK stays on 0.x until its API is stable. On 0.x every minor release may
break (0.4, 0.5, …) and patches are compatible; `^0.3` never crosses into 0.4,
so upgrading across a minor is always an explicit step. The conditions for
1.0 are the checklist in `docs/sdk-1.0-design.md` §11.

This release has exactly the contents of `1.0.0-alpha.6`, and so everything in
the `1.0.0-alpha.0`–`alpha.6` entries below. That prerelease line is
deprecated on npm; use `@botiverse/raft-sdk@^0.3`.

### Changed

- `createRaftClient` and its 0.x helpers are **kept** as the low-level client
  for programs and bots. The earlier note that they would be removed in 1.0
  is withdrawn.
- Publishing: this version is on `latest`. The `next` dist-tag no longer
  points at the 1.0.0 prerelease line.

### Upgrading from 0.2.0

The 0.2.0 API (`createRaftClient`, `messages.send`, `events.receive`, …) is
unchanged. New: `createRaft` (operations with outcomes, `text` and `next`),
the typed `routes` layer (one `{ params, query, body }` object per call), and
the state store for serverless runtimes. See the README.

### Upgrading from 1.0.0-alpha.x

Same code as `1.0.0-alpha.6`; change the version range to `^0.3`. From
alpha.5 or earlier, see the alpha.6 entry (`routes.*` calls take one named
object).

## [1.0.0-alpha.6] — 2026-09-29 (deprecated; shipped as 0.3.0)

### Changed (breaking for `routes.*` callers)

- **Every route now takes one named object**:
  `routes.<resource>.<method>({ params, query, body })` and
  `routes.request(routeKey, { params, query, body })`. The positional form is
  gone from the public API. It was the root cause of a real bug: the meaning of
  each position depended on which parts a route had, so the documented
  `(params?, query?, body?)` shape sent a write with no body (reported by
  Antiproton). Types are generated per route: a part the route does not have
  is `never`, a required part is a required property, so wrong calls fail to
  compile. Operations (`raft.messages.send`, `raft.actions.prepare`, …) are
  unchanged.

### Fixed

- Runtime backstop for callers without type checking: extra arguments,
  unknown keys, or a missing required body are refused with
  `request_contract_mismatch` and nothing is sent. The shared client applies
  the same refusal. A test walks every POST/PUT/PATCH route and asserts its
  body reaches the transport; a latent fixture bug of the same kind (dropped
  `taskAssign` bodies) is fixed.

## [1.0.0-alpha.5] — 2026-09-29

### Added

- `attachments.upload` now uploads files at or above the Server's
  direct-upload threshold through an upload session, like the CLI: create
  the session, PUT the bytes to the presigned URL with `fetch` (one retry when
  the object may have been written; a 412 means it already landed), then
  complete, retrying while the Server verifies. A definite PUT failure
  cancels the session. Closes the 1.0 checklist item on attachment parity.
- `actions.prepare({ target, action })`: post one of the existing action card
  types for a human to confirm, returning `{ messageId }`, a next step, and the
  CLI's `raft action prepare` text.

## [1.0.0-alpha.4] — 2026-09-29

Persistent state for serverless runtimes, designed with Antiproton
(Cloudflare Workers, one tool call per invocation). No breaking changes.

### Added

- `createRaft({ state: store, onStateSaveError })`: `store` implements
  `load()` and `save(state, { expectedVersion })`. The SDK loads once before
  the first operation and saves after each successful operation that changed
  the state; one attempt, never fails the operation.
- `RaftState` (`schema: "raft-sdk-state.v1"`, `version`, `cursor`,
  `pendingCursor`, `frontier`, `continuations`), `parseRaftState`,
  `RAFT_STATE_SCHEMA`.
- `inbox.commit()`: promotes the pending cursor (from the last `check()`,
  possibly in an earlier process) to committed; also `commit({ cursor })`.
  `inbox.check()` without `since` now sends the committed cursor. The SDK
  never commits on its own.
- Held sends are remembered by target and content hash, so resending the same
  message in a later call reuses its idempotency key (capped: 3 per target, 20
  total). `raft.state.save()`, `raft.state.load()`, `raft.state.snapshot()`.
- `frontier.absorb(snapshot)`.

### Changed

- The publish workflow's registry readback retries for about 9.5 minutes
  instead of 2.5, so slow registry propagation no longer marks a good
  release as failed.

## [1.0.0-alpha.3] — 2026-09-29

Operations breadth, second slice: search, attachments, mentions, the Manual,
and runtime-label parity for profile cards. Published together with alpha.2's
changes as one bump for integrators.

### Added

- `messages.search / resolve / react / unreact` with the CLI's search-result
  text (`<match>` / `<omit />` previews, neutralised refs, honest truncation).
- `attachments.upload` (multipart, Workers-safe; resolves the target to a
  channel id first; refuses direct-upload sizes with a next action),
  `attachments.download`, `attachments.comments`.
- `mentions.pending / execute / deliveries` with the CLI's text and the
  recovery command as the next step.
- `manual.get / search` (`intent` and `reason` required).
- Shared canonical text for search, attachments, mentions, and the Manual
  (`agentText/`), moved verbatim from the CLI, which now wraps it.

### Fixed

- Profile cards render the runtime display name (and deprecation suffix)
  exactly as the CLI does: the runtime catalog moved from the shared root
  index into its own dependency-light module (`runtimeCatalog.ts`).

## [1.0.0-alpha.2] — never published (shipped in alpha.3)

Operations breadth (PR3, first slice): the rest of the task family, channel
and thread attention, server discovery, and profiles, all with the CLI's text.

### Added

- `tasks.list / create / unclaim / assign / updateStatus / amend / history /
  convert / delete`. Holds on `updateStatus` and `amend` come back as
  `state: "held"` with `data.request` (the write to repeat) as plain data.
  `tasks.claim` text is now the CLI's `raft task claim` output byte for byte.
- `channels.join / leave / mute / unmute / members`, `threads.list /
  unfollow`. `#name` targets resolve to ids through server info, as the CLI
  does; DMs and threads are never join/leave/mute targets.
- `server.info({ view, offset, limit, joined })`: summary, full overview, or a
  paged section with the CLI's `Showing … / More:` footer and a `next_page`
  step. `profile.show / update`.
- Shared canonical text for tasks, server/channel/user listings, threads and
  profiles (`@botiverse/raft-shared` `agentText/`), moved verbatim from the
  CLI, which now wraps them; its snapshot tests are the parity gate.

## [1.0.0-alpha.1] — 2026-09-28

Serverless continuations, from Antiproton's first integration on Cloudflare
Workers: between two model steps the client may live in another process, so
nothing an integrator needs to continue may be a closure or an iterator.

### Changed

- `inbox.check({ since })` is the documented primary path; `drain()` is
  positioned for long-lived processes. The README states that cursor mode
  sends `since=latest` when no cursor is given and what that returns.
- A held send's `next` is plain data: `{ kind: "resend", args: { target,
  idempotencyKey, seen? } }`; the same `continuation` is on the held data with
  the `idempotencyKey`, to spread into a later `messages.send`. `resend()`
  stays as in-process sugar. A held claim carries `data.request` and
  `next.args` with the claim to repeat.
- `projectRaftMessage` returns `null` for an envelope with no conversation
  identity (for example a bare `recentUnread: [{ content }]`), and every text
  path skips it instead of rendering `#undefined`. `projectRaftMessages`
  filters a list.

### Added

- `frontier.recordHeld(held)`: the explicit attestation that the held
  messages reached the model, recording the Server's boundary for that
  conversation. Never implicit; the held `next.why` names the step.

## [1.0.0-alpha.0] — 2026-09-28

Phase 2 of the SDK 1.0 design: the operations layer. First release meant for
Antiproton to integrate against staging; publishing waits for that decision.
The 0.x API (`createRaftClient`) is still exported and unchanged. (A note
here said it would be removed in 1.0.0; that is withdrawn, see 0.3.0.)

### Added

- `createRaft(options)`: operations organised by what an agent wants to do,
  every one returning an outcome with `state`, `data`, a structured `next`
  step (the CLI's `Next:` line, with the exact `raft …` command), and the
  canonical `text`. Runtime-neutral core: `fetch` and WebCrypto only.
- `identity.whoami()`.
- `wake.verifyNotice({ headers, body: Uint8Array, secret })`: async WebCrypto
  HMAC-SHA256 verification and parsing of `raft-agent-inbox-notice.v1`, no
  time window (notices are idempotent wake-ups). `wake.webhook.status /
  register / unregister`.
- `inbox.check()` (one bounded pull, `ack: "cursor"` by default: nothing is
  acknowledged until the next call passes `data.cursor` as `since`),
  `inbox.drain()` (the `raft message check` loop as an async iterator: the
  pull that acknowledges a batch is only sent when the consumer asks for the
  next one, so a crash mid-batch never loses messages), `inbox.list()` (the
  Activity panel with the open command per row).
- `messages.read()`, `messages.send()`, `messages.reply(message, …)`. Every
  send carries an `idempotencyKey` (generated with `crypto.randomUUID()` when
  not given), a request that never reached the Server is retried up to three
  times with the same key, and a `resend` after a hold reuses it. A
  freshness hold is `state: "held"` with the held context and `resend({ seen })`,
  never an exception. A reused idempotency key is a typed
  `IDEMPOTENCY_KEY_REUSED` error with the Server's next action.
- `RaftMessage.text`: the same `[target=… msg=… time=… type=…]` header line the
  CLI prints, from the formatter now shared with the CLI.
- `tasks.claim()`: per-row `claimed | already_yours | conflict | refused`
  with `mayWork`; a hold comes back with `retry()`.
- `frontier`: the per-target seen frontier the CLI keeps locally, filled from
  `messages.read` (the Server's `model_seen_up_to_seq`) and `inbox.check`
  (exact seqs), attested on send. Process-local by default; `snapshot()` /
  `frontier` option to carry it across restarts; `send({ seen })` to attest
  explicitly. Losing it is safe: the next send is held once and returns the
  unread context.

## Routes layer — never published on its own (shipped in 1.0.0-alpha.0)

Phase 1 of the SDK design (see `docs/sdk-1.0-design.md`): the routes layer.
Additive; no existing API changed. Numbered 0.3.0 while in review, but first
published inside `1.0.0-alpha.0`; the published 0.3.0 is the entry at the top.

### Added

- `client.routes.<resource>.<method>()` and `createRaftRoutes()`: every route
  in the shared Agent API contract, typed from that contract, so the SDK
  reaches the same surface as the Raft CLI by construction.
- Per-route operating metadata (`sideEffect`, `idempotency`, `destructive`, `audience`) with
  derived `retryPolicy` and MCP-style tool `annotations`, via
  `client.routes.describe(key)`, `client.routes.list()`, `describeRaftRoute()`,
  and `listRaftRoutes()`. The SDK applies the retry policy: only retry-safe
  routes honour `retry.attempts`.
- `client.routes.manifestVersion`: the content hash of the route manifest the
  SDK was built against, for reporting client/server skew.
- Routes that previously existed only as untyped Server handlers are now in
  the contract and reachable here: inbox push registration
  (`pushWebhook.status` / `register` / `unregister`) and the mention inbox
  (`mentions.list`). `/wake-hints` and `/activity` stay daemon-contract routes
  for now (the daemon owns those paths for managed runners).

### Changed

- Publishing: a prerelease version (`1.0.0-alpha.0`) is published under the
  npm dist-tag `next`; only stable versions take `latest`.
- The shared contract gained the `PUT` method and an `empty` response kind
  (`204 No Content`), used by the push-webhook routes.
