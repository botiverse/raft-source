# @botiverse/raft-runtime-form

Released runtime form definitions and the rules for changing them.

## Runtime form contract versioning

**v2 wire reads are retired (2026-12-02, #wg-runtime-form:#20).** All three
runtime-form read routes — `GET .../runtime-forms/v2/:runtimeId`,
`GET .../runtime-forms/v2/:runtimeId/option-sources/:sourceId`, and
`GET /api/agents/:id/runtime-form` — require `clientCapabilities` to advertise
`runtime_form.v3` and serve protocol v3 exclusively. Any request without
`runtime_form.v3` answers HTTP 410 with
`{ error: "This version of the app no longer supports creating or editing agents. Please update the app.", code: "runtime_form_v2_retired" }`
(after the route's normal auth/membership/permission checks), so pre-v3 app
builds (~0.13% of requests when retired) show an update-the-app message. Submit
routes (`POST /api/agents`, `PATCH /api/agents/:id`) continue accepting
`formDefinitionRef.protocolVersion` `2` or `3`, and the internal registry keeps
building v2 shapes that `runtimeFormV3.ts` converts at the edge.

**v1 is retired (2026-11-18, #wg-runtime-form:#20).** Both v1 routes,
`GET .../runtime-form-definitions/:runtimeId` and
`GET .../runtime-form-definitions/:runtimeId/option-sources/:sourceId`, stay
registered and answer HTTP 410 with
`{ error: "This version of the app no longer supports creating or editing agents. Please update the app.", code: "runtime_form_v1_retired" }`
for every runtime, so the old app builds that still call them (no version
header; about 2,000 requests a week against 55,000 on v2 when retired) show an
update message instead of a generic 404. Clients use the v3 form at
`.../runtime-forms/v2/:runtimeId?clientCapabilities=...,runtime_form.v3`. The v1 description below is kept as the
history of the frozen samples; the samples stay as fixtures for the v2
conversion and the server's contract tests, and the runtime-options row still
carries the v1 `formDefinitionRef` for Built-in Pi and Kimi SDK.

The server sent agent create/edit forms (Built-in Pi, Kimi SDK) as a
versioned definition: `GET /api/servers/:id/machines/:machineId/runtime-form-definitions/:runtimeId`
(retired, see above), identified by `schemaVersion` (for example
`builtin-pi.create.v3`). Installed mobile builds parse that definition by version and refuse to render the whole
form when it differs from what they expect. Released mobile builds stay on
phones for a long time, so a released `schemaVersion` must never change shape.

This came out of the 2026-09-27/28 incidents: #8273 renamed a `dataSchema`
title without a version bump and the Built-in Pi form disappeared on iOS; the
fix was #8476, shipped as 1.18.3 (discussion `#raft-mobile-reconcile:3a0de29d`).

### Rule

A released `schemaVersion` is immutable. A change that makes the served
definition differ from that version's golden sample must either be reverted or
ship under a new `schemaVersion` with its own golden sample.

**Why everything counts as structure.** Mobile builds released before
mobile #2707/#2708 compare `dataSchema` titles, the field list, field order, required
fields, the advanced list and enum value sets literally (`botiverse/mobile`
`ComputersApi.kt`, `toBuiltInPiDomain`); #2707/#2708 relaxed titles only. Those
builds stay installed for months, so the golden sample freezes the whole
definition of a released version, `uiSchema.localization` text included, and
the server serves that sample verbatim.

**Where change goes instead.** New fields, copy and options go to a new version.
The planned v2 protocol (a generic renderer that tolerates unknown fields and
options, web first, then mobile) is where the form is meant to evolve; released
v1 versions stay frozen for the clients that still ask for them.

Option data is not frozen: provider display names and model catalogs change
with providers. A released Built-in Pi provider id must stay, because saved
agents and installed clients carry it; lists may grow.

### Golden samples

- Location: `packages/runtime-form/released/<schemaVersion>.json`.
- Content: the response body the released server sent, plus a `provenance`
  header recording `schemaVersion`, the release branch, the server commit and the
  capture date. A sample must trace to a released server.
- Serving: until v1 was retired (2026-11-18), the server answered
  `GET runtime-form-definitions/:runtimeId` for a released version from this
  sample (`releasedRuntimeFormDefinition`), not from code, so later code changes
  could not reach installed clients. That route now answers 410.
- Guards: `src/released.test.ts` checks every sample is registered with
  provenance; `packages/server/src/services/runtimeFormContract.test.ts` requires
  every released version (still used for submit validation) to have a sample and, until a new version is
  introduced, keeps the code builder equal to it so server-side validation stays
  aligned with the form clients render.

### When the contract test is red

Only two fixes are legal:

1. The change was unintended: revert it.
2. The change is intended: bump the `schemaVersion`, capture a new golden sample
   from the released server once it ships, and keep the old sample.

Rewriting an existing sample so the test passes defeats the guard. A reviewer
who sees an edited sample under `packages/runtime-form/released/` should reject the PR unless it
also bumps the version.

### Bumping a version

1. Add the new `schemaVersion` constant and change the definition.
2. Add its golden sample; keep the old one.
3. Coordinate with the mobile owner: released builds only accept the versions
   they know, and the server currently serves only the latest version (a stale
   `schemaVersion` query returns 409). Until version negotiation exists, a bump
   is a breaking change for installed builds and needs a mobile release first.
4. Name the version change and the affected fields in the PR description.

### Not covered yet

- Version negotiation: serving an older `schemaVersion` to the clients that ask
  for it. Needed before a bump can be non-breaking.
- Mobile-side check: the same golden samples run through the mobile parser in
  mobile CI, with a server-side check that the mobile copy matches (task #1217,
  with the mobile owners).

## Protocol v2

`GET /api/servers/:id/machines/:machineId/runtime-forms/v2/:runtimeId` returns
the current form, with no `schemaVersion` pin; option values come from
`…/runtime-forms/v2/:runtimeId/option-sources/:sourceId`. Producer:
`toRuntimeFormV2`; reference client parser: `parseRuntimeFormV2` (web uses it;
mobile mirrors it). Agreed in `#raft-mobile-reconcile:3a0de29d`.

Copy language: the form, the edit form (`GET /api/agents/:id/runtime-form`)
and option sources read `Accept-Language` (BCP 47). Any Chinese range gets
`zh-CN`; anything else, or no header, gets English. Only display copy changes
(`uiSchema.localization` and generic option labels such as "Default"); values,
structure and model/provider names never do, and copy without a translation
stays English. Responses carry `Content-Language` and `Vary: Accept-Language`.
Clients send their app display language, not the system's. Server table:
`packages/server/src/services/runtimeFormV2Copy.ts`.

The response still carries `schemaVersion` as a read-only label of which form
the server built (useful when debugging); v2 clients never pin or negotiate on
it.

Which runtimes have a v2 form: the server's v2 registry
(`packages/server/src/services/runtimeFormV2Registry.ts`), one entry per
runtime with its definition, option sources, form values ↔ runtimeConfig
mapping and write-only runtimeConfig secrets. Today: Built-in Pi, Kimi Code,
OpenCode, Codex, Grok, Claude, Cursor, Pi, Antigravity CLI, and the deprecated Kimi CLI, Gemini CLI and Copilot CLI (edit
only: the admission row offers a deprecated runtime only as an agent's current
runtime, and a create with one is refused like any deprecated create). OpenCode
and Kimi CLI take their model list from the Computer's probe; when the probe is
not live (missing config, no models, unsupported, error, timeout, offline) the
option source is still a normal `select`, built from the bundled
`RUNTIME_MODELS` list as the legacy web form does. Gemini uses that list
directly. Antigravity picks its model itself: its form has only environment
variables and a save keeps the stored model. Codex and Grok (batch 3a) take
their model list from the probe too, but their forms list client capabilities
(item 7): each model option carries the reasoning efforts it allows, the effort
labels come from `choices`, the model source reports its `status`, and Codex
accepts a typed custom model. Grok's admission row (and so its v2 marker)
follows the Grok runtime feature flag. Claude, Cursor and Copilot (batch 3b)
follow the same pattern: all three take their model list from the Computer
(Claude's and Copilot's Computer answers with their declared static catalog,
Cursor's asks the Cursor CLI) and accept a typed custom model; Claude and
Copilot have a reasoning effort, Cursor none; Claude also has fast mode, a
Default/Custom provider select (a static `provider` source, no `status`) whose
Custom choice shows an API URL and a write-only API key, and an advanced Claude
Command. On edit a blank API key keeps the stored one while the API URL is
unchanged. The Claude key is write-only on both the v2 form and the v1 agent
read (`GET /api/agents[/:id]` blanks it to `""`; web and mobile 1.24+ edit
through `GET /api/agents/:id/runtime-form`, and legacy v1 PATCHes with a blank
key keep the stored one while the API URL is unchanged). Pi (batch 4, the Pi CLI
runtime, not Built-in Pi) has a provider select: Configured (the Computer's own
Pi auth.json) or a Pi built-in provider (today DeepSeek) with a write-only API
key. Configured takes its model list from the Computer's Pi probe and accepts a
typed custom model; a built-in provider offers only its own model list. The
contract has no select that both depends on another field and accepts a typed
value, so these are two fields, `model` (select) and `providerModel`
(dependent_select on `provider`), each shown for its provider and each with
its own reasoning effort field; both fill runtimeConfig.reasoningEffort. On
edit a blank key keeps the stored one while the provider is unchanged, and the
v1 agent read blanks the key as for Claude. Every runtime in
the catalog now has a v2 form. The runtime admission row
(`GET .../runtime-options`) carries `runtimeFormV2: { protocolVersion: 2 }` for
every registered runtime; web opens v2 by that marker and has no v1 form any
more (a row without it shows the form as unavailable). The marker is
independent of the row's v1 `formDefinitionRef`: a runtime can have a v2 form
and no v1 form, and then the row has no `formDefinitionRef`. Mobile asks the v2
endpoint directly and fell back to v1 on 404; the v1 routes are retired and
answer 410 `runtime_form_v1_retired` for every runtime (see the top of this
section).

Client obligations:

1. Tolerate: ignore unknown keys at every level; never reject the form for them.
2. Render by field kind, not name: `string` → text (`writeOnly` → secret,
   `format: "uri"` → URL); `boolean` → switch; `object` of strings → key/value
   editor; a field with `x-optionSource` → select, or dependent select when its
   source is `dependent_select`.
3. Order by `uiSchema.order`, then any remaining fields; `layout.advanced` goes
   under Advanced; apply `visibility`; label from `localization`, else `title`,
   else the key. Advanced starts open when any visible field in it has a
   non-blank value (`runtimeFormV2AdvancedStartsOpen`), so a value in effect is
   never collapsed out of sight; the user may close it. A `hint` may contain
   inline Markdown links `[text](https://…)`: render them as links opening
   outside the app; nothing else is Markdown, and a non-https or malformed
   link stays plain text.
4. Changing a field: a field that depends on it (`dependsOn` / `derivedFrom`)
   keeps its value while the new parent still lists it (switching models keeps
   the chosen effort), and otherwise takes its default. "" (Default) is kept
   only when the old parent listed choices too
   (`applyRuntimeFormV2Change`; #wg-runtime-form:2b064209).
5. Unknown field kind: optional → skip it and keep its stored value; required →
   show the form, ask the user to update, and disable saving
   (`blockingFieldKeys`). Never drop the whole form.
6. Submit field values, not a runtimeConfig: `POST /api/agents` with
   `formDefinitionRef: { protocolVersion: 2, runtimeId }` and `formValues`
   keyed by `dataSchema` property name. The server assembles the runtimeConfig
   (`buildRuntimeConfigFromFormValues`) and validates it like a v1 request;
   errors point at `/formValues/<field>`, including ones found after assembly
   (the server rewrites `/runtimeConfig/...` pointers). On create the server
   ignores keys it does not assemble, so "send back unrendered values" only
   matters for edit.
7. Edit is the same form: `GET /api/agents/:id/runtime-form` returns the v2
   form plus `values`, the agent's current field values. writeOnly fields are
   never included; the client shows them blank and, on edit, a blank writeOnly
   field means "keep the stored value" (a changed provider with a blank secret
   is refused). Save with `PATCH /api/agents/:id`, same `formDefinitionRef` and
   `formValues` as create.
   The edit body may carry `writeOnlyKeepRequiresUnchanged`
   (`{ "/apiKey": ["/provider", "/apiUrl"] }`): the fields the stored secret is
   bound to. While a listed, visible field differs from `values` (compared as
   strings, trimmed, trailing `/` removed) a blank secret cannot be kept: show
   it as required, say a new one is needed, and block saving. Optional and
   advisory (no capability name); a client that ignores it gets the server's
   `api_key_required` on save. Today Claude (`/provider`, `/apiUrl`), Pi
   (`/provider`) and Built-in Pi (`/providerId`, `/baseUrl`) send it, from the
   registry secret's `form` binding, which
   `packages/server/src/services/runtimeFormV2WriteOnlyKeep.test.ts` keeps equal
   to what its `keepsIdentity` checks.

8. Required client capabilities: the form may list
   `requiredClientCapabilities: string[]`, capabilities the client must
   implement beyond the base renderer. Absent or `null` means `[]`. If the list
   contains a name the client does not implement, or the value is not an array,
   or an entry is not a string, the whole v2 form is unavailable to that client:
   fall back to the v1/legacy form (mobile) or show the form as unavailable
   (web, which has no v1 form), never render part of it
   (`missingRuntimeFormV2Capabilities`). Names, frozen (contract docs carry
   the full rules):
   - `select.custom_value`: `OptionSource.customValueAllowed` (kind `select`
     only; dependent_select keeps `customValueAllowedByValue`). Render a
     combobox: pick a listed option or type a value. The server stores a
     listed value as a preset and an unlisted one as a custom value; required
     still means non-empty. On edit a stored value that is not listed is shown
     and submitted as typed, never reported as not-a-choice.
   - `choice.labels`: `FieldCopy.choices` (`{ label, description? }` by option
     value) for `select` and `derived_select`. Label: `choices[value].label`,
     else the option's `label`, else the raw value; `description` only from
     `choices`; keys matching no option are ignored.
   - `option_source.status`: `OptionSource.status` (`live` | `fallback` |
     `unavailable`), `reason` (`probe_timeout`, `probe_failed`,
     `missing_config`, `no_models`, `unsupported`, `machine_offline`,
     `not_signed_in`, `runtime_outdated`; absent when live) and `retryable`
     (absent/false when live). One status per source, worst wins
     (unavailable > fallback > live), dependent_select included.
     `unavailable` has no options. A required field whose source is unavailable
     shows the status (and a retry when `retryable`) and blocks submit; an
     optional one is hidden. Retry re-requests the same source with
     `?refresh=1` (the server asks the Computer again, bypassing its model-list
     cache). A source-level failure never sends a client back to v1: that is
     only for a form-level 404 or protocol error.
     Additive `state`, sent only when the Computer did not answer in time (the
     server waits at most 6s, below the 8s cross-replica replay budget):
     `stale` with `fetchedAt` when the list is the last one it reported (status
     `fallback`, reason `probe_timeout`, retryable), `unavailable` when there is
     no earlier list. The server keeps the Computer's request running, caches a
     late answer for ten minutes (Redis, shared across replicas), and also
     answers from that cache when the replay to the owner replica fails, so
     these reads never answer 504
     (`packages/server/src/services/computerProbeCacheService.ts`).

   - `provider.saved_connection`: saved provider connections inside the form.
     Retired: the Raft server removed saved provider connections
     (`provider_connections_v0`) and no form lists this capability any more;
     clients may keep parsing it. As it was specified (Built-in Pi): `Option.connectionId` (with the hard constraint
     `value === "connection:" + connectionId`), `underlyingProviderId`,
     `group` (`saved` first, then `direct`), and `unavailable`/
     `unavailableReason` for an edit whose bound connection is not selectable
     right now — it stays visible and blocks the save instead of being
     silently rewritten. Fields the connection owns are marked
     `x-connectionOwned` in the form: while a connection is selected the
     client renders them disabled with a placeholder, treats them as not
     required, and keeps them out of `formValues` entirely (never empty
     strings); moving off a connection restores their own visibility/required
     rules and clears them. The client never submits a secret for a connection
     selection, and the server refuses any owned-field value on one (empty or
     null included), re-resolving the connection by id in the current server
     scope. The form also carries `Definition.revision`, an opaque token the
     client echoes on every option-source request as `?formRevision=`: absent
     keeps the plain direct-option protocol (a server never sends connection
     options to an unrevisioned request), matching answers within the form's
     declared range, and a mismatch is a typed 409 `form_revision_stale`
     (`recovery: refetch_form`) — the client refetches the whole form and
     never merges options across builds.

   The server sends these fields only on the v2 endpoints, per registry
   entry (not by inspecting the request): a runtime without a probed source
   (OpenCode, Kimi CLI, Gemini, Antigravity) gets its option sources exactly
   as before. `choice.labels` and `option_source.status` stay reserved and
   known to every client, but no form lists them any more: every client that
   renders v2 (web, mobile >= 1.15) implements both, so a failed source marks
   only its own field unavailable on any form. Today Codex, Claude, Cursor,
   Copilot and Pi list `select.custom_value`; no form lists
   `provider.saved_connection` any more (saved provider connections are
   removed). A v2 option-source request that still carries `?formRevision=`
   (from a form served before that) gets the 409 `form_revision_stale` and
   refetches the form.

   How the server maps the Computer's model probe
   (`packages/server/src/services/runtimeFormV2SourceStatus.ts`):

   | probe outcome | reason | retryable |
   |---|---|---|
   | live with models | (status `live`) | (absent) |
   | missing_config | missing_config | false |
   | no_models, or live with no models | no_models | true |
   | unsupported | unsupported | false |
   | error `detect_timeout`, or the server's wait timed out | probe_timeout | true |
   | error `computer_offline`, Computer not routed / socket not ready | machine_offline | true |
   | error `runtime_not_authenticated` (the CLI is signed out there) | not_signed_in | true |
   | error `protocol_unsupported` (the CLI is too old to list) | runtime_outdated | true |
   | any other error or thrown failure | probe_failed | true |

   Codex, Grok, Claude, Cursor, Copilot and Pi serve the bundled model list as
   `fallback` whenever the probe is not live, so `unavailable` only happens for
   a runtime with no bundled list. The legacy form does the same for all but
   Pi: its Configured list then offers only a typed model, while v2 also offers
   Pi's bundled "Configured Default / Auto" entry. Pi's provider and
   built-in-provider model sources are static and carry no `status`.

   Submitting a reasoning effort: the ordinary validation only knows the
   bundled models, and drops an effort a model does not declare there. A v2
   submit for these runtimes therefore asks the Computer once more: when the live
   list names the selected model, its option decides (the effort is kept if
   offered, refused at `/formValues/reasoningEffort` if not, and the model is
   stored as a preset); otherwise the static rule stands.

Model sources may carry `unavailableOptions` (`[{ value, label, reason? }]`,
no capability name): models the Computer's runtime itself listed as disabled,
listed apart from `options` so a client that ignores the field never offers
them. Raft's bundled catalog never adds entries: when the Computer provides a
list, that list alone decides. `reason` is the runtime's own text (render as
plain text); absent when the runtime gave none. Clients draw them
after the list as a disabled group; the server sends them only for a live
Computer list, never on the bundled fallback, and never on v1 option sources.

The server may add optional fields, change copy, add options or enum values and
reorder. A new required field or a new field kind is breaking: ship it behind a
`requiredClientCapabilities` name so older clients fall back instead of
rendering a form they cannot complete. The server remains the validator.

### Generated wire types

`contract/runtime-form-v2.contract.json` is the single source for the v2 wire
shape (artin, `#raft-mobile-reconcile:3a0de29d`). `pnpm --filter
@botiverse/raft-runtime-form contract:generate` writes:

- `src/generated/runtimeFormV2.ts`: TypeScript types for the server and web;
- `generated/kotlin/RuntimeFormV2.kt`: kotlinx.serialization data classes for
  mobile (decode with `ignoreUnknownKeys = true`; enumerated strings stay
  `String` so an unknown value never fails decoding);
- `generated/runtime-form-v2.schema.json`: JSON Schema, used by
  `src/contract.test.ts` to check every released form served over v2.

The package test fails when a generated file is stale. What is generated is the
protocol, not each form: form contents stay server data delivered at runtime.

## Protocol v3

A client that advertises `runtime_form.v3` (query `clientCapabilities`,
comma-separated, on the definition, edit-form and option-source requests) gets
v3 shapes from `.../runtime-forms/v2/:runtimeId`,
`.../runtime-forms/v2/:runtimeId/option-sources/:sourceId`, and
`/api/agents/:id/runtime-form`. Since 2026-12-02 (#wg-runtime-form:#20),
requests without `runtime_form.v3` answer HTTP 410 `runtime_form_v2_retired`
with an update-the-app message. The server keeps building v2 internally and
converts at the edge (`packages/server/src/services/runtimeFormV3.ts`). v3
implies `dependent_select.custom_value_with_options`.

What differs from v2 (contract docs carry the details):

- `protocolVersion: 3`; a v2 parser rejects it (fail closed).
  `requiredClientCapabilities` is absent: v3 implies every v2 name and the
  list is reserved for future breaking additions. `revision` is on every
  form; echo it as `?formRevision=` (409 `form_revision_stale` = refetch).
- `uiSchema.rules` replaces `visibility`: at most one
  `{ scope, effect: SHOW | HIDE, condition: { scope, schema } }` per field.
  Condition keywords: `const`, `enum`, `pattern`, `not`, `anyOf`, `allOf`,
  `properties`; an absent value is `""`. Anything else (keyword, effect,
  scope, or a pattern outside the portable subset below) makes the whole
  form unavailable. `dataSchema.allOf`
  (`{ if, then|else: { required } }`) adds conditional required. A field
  hidden by a rule is not validated, not required and not submitted.
  `src/v3Rules.ts` is the evaluator; `fixtures/v3.conditions.conformance.json`
  is the table every client runs.
- `const` / `enum` compare structurally: objects are equal when they have the
  same keys with equal values, in any key order; arrays compare in order;
  scalars by type and value (`true` is not `"true"`).
- `pattern` is a portable regex subset (`isPortableRuntimeFormV3Pattern`),
  unanchored unless it anchors: `^` / `$`; literals, with a backslash only
  before a syntax character `^ $ \ . * + ? ( ) [ ] { } | /` (and `-` inside
  a class); character classes `[…]` / `[^…]` with ranges (a literal `-` only
  first or last, no nested `[`, no `&&`, not empty); `.`; quantifiers
  `* + ? {m} {m,} {m,n}` directly after a literal, `.`, class or group; groups
  `( )`; alternation `|`. Anything else is outside the subset: lookahead and
  lookbehind, `(?…)` groups (named, non-capturing, inline flags),
  backreferences, `\d` / `\w` / `\s` / `\b` / `\p{…}` and every other
  escape, lazy, possessive or stacked quantifiers, a bare `]` `{` `}`. Matching
  follows ECMAScript: `$` matches only at the very end (a JVM evaluator uses
  `\z`, not `$`), and `.` excludes only `\n`, `\r`, U+2028 and U+2029 (a JVM
  `.` also excludes U+0085, so use `[^\n\r\u2028\u2029]`). The server emits
  no pattern condition today: `^connection:` was the only one, for the
  retired saved provider connections.
- Saved connections (retired: the server no longer sends them; the fixtures
  `builtin.*saved-connections*` and `builtin.edit.connection-unavailable`
  keep the shapes for client conformance): no `x-connectionOwned`. An owned
  field without its own visibility HIDEs while the provider matches `^connection:`; one with
  visibility (a gateway URL) is simply not listed for connections. A required
  owned field moves to `allOf[{ if: provider matches ^connection:, else:
  { required } }]`. Fields a provider shows that a connection does not own
  (the model limits) list the values of the connections whose provider is in
  their SHOW condition: a gateway's, and a preset's where the target Computer
  runs that provider's typed model id through a saved connection (Built-in
  catalog `customModelConnectionProviderIds`; none on Computers released
  before it, which run one only directly). The connection set is folded into
  `revision`. Such a saved preset connection takes a typed model id and the
  limits on the same terms as its provider chosen directly. A v2 client
  shows a connection's fields by its `underlyingProviderId`, so on a
  Computer that runs a typed id only directly it still shows them for a
  preset connection, and the save is refused
  (`builtin_custom_model_upgrade_required`). The server still refuses any
  owned-field value on a connection submit
  (`savedConnection.connectionOwnedFields`).
- Reasoning effort (Codex, Grok, Claude, Copilot, Kimi Code, Pi): no
  `x-optionsFrom`. The field is an `x-optionSource` dependent_select on the
  model (`dependsOn: /model`; Pi's built-in providers: `/providerModel`,
  keyed by its model ids, which are unique across providers). Each listed
  model with efforts has a key, `{ value: "", label: "Default" }` first (`""`
  is stored as null; the server localizes the label and clients show it
  as-is), `defaultValueByValue` its default; the source mirrors
  the model source's status. A model without a key (a typed model) hides the
  optional field and keeps its value (an edit submits the stored one).
  Refreshing a source re-requests its dependents. Codex (a pass-through
  runtime, #oar-raft:#117): a live model's levels keep the order its
  Computer's list declares, and a level Raft has no copy for is listed under
  its own id; the served definition (create and edit) gives such a level
  `choices` copy from the Computer's `reasoningEffortDetails` (the runtime's
  name, else the id; its description), taken from the first live model that
  has one, since choice copy is per field. Known levels keep Raft's copy; the
  bundled fallback keeps catalog order.
- Codex speed (`speed`, #wg-runtime-form:#27/#31), v3 only: mutually exclusive
  with `fastMode` per model via `uiSchema.rules` (a v2 body omits `speed`).
  Models whose Computer lists two or more fast tiers (`serviceTierChoices`)
  hide `fastMode` (`HIDE`) and show `speed` (`SHOW`), an `x-optionSource`
  dependent_select on `/model` with Standard (`""`, default) first followed by
  each fast tier by id (`priority`, `ultrafast`, …) with Codex's own labels;
  single-tier models hide `speed` and show only the `fastMode` checkbox;
  models explicitly declaring zero fast tiers hide both. Stored in
  `runtimeConfig.mode` (`kind: "default"` / `"fast"`, optional `serviceTier`)
  and checked against the Computer's live list.
- Codex access (`codexAccess`, task #113), v2 and v3: a static select
  (`codexAccess` source, like Claude's provider) with All Access (`full`,
  the default), Auto (`auto`) and this Computer's Codex config (`inherit`),
  each described in `choices`. `full` is never stored:
  `runtimeConfig.codexAccess` is absent for All Access. An edit that omits
  the field keeps the stored choice. The Server refuses `auto`/`inherit` for
  a Computer that does not advertise `codex-access:v1`.
- Unavailable options only in `OptionSource.unavailableOptions` (never
  `Option.unavailable`); entries may carry `connectionId`,
  `underlyingProviderId`, `group`, `providerKind`, and `reason` as plain text.
  Draw them after the list, grouped by `group` (else "Not available on this
  computer"). A current value equal to one shows selected-and-unavailable and
  blocks saving (`option_unavailable`), except on a source with
  `customValueAllowed`, which accepts it as typed.
- Submit: `formDefinitionRef.protocolVersion` 2 or 3, same `formValues`.

Fixtures: `fixtures/*.v3.json` (server-produced, byte-locked by
`packages/server/src/services/runtimeFormV3Fixtures.test.ts`, except the
retired saved-connection ones, which the server no longer produces) and the
conformance table.

## Kitchen sink and visual cases

`fixtures/kitchen-sink-<page>.*` is a generated set of v3 create forms with a row for every
field kind the protocol has (`RUNTIME_FORM_V2_FIELD_KINDS`) in each state a
client draws: empty, filled, required-missing, invalid, shown / hidden /
required by a v3 rule, the Advanced group, choice labels, option sources that
are live, fallback, stale, unavailable (with Retry), being retried (the only
per-source loading state: sources load with the form) and unavailable while
optional (hidden), a value no longer available, a value not listed, typed
values, dependent selects that are list-only, a combobox, typed-only or have no
list for the parent's value, and the unsupported kind (a `number` field: the
protocol has no number kind; optional is skipped, required blocks saving). It is
cut into pages (`KITCHEN_SINK_PAGES`: `inputs` and `choices`, each kind on one
page), because a full-length capture stops at 2700 dp on every provider; a page
over `KITCHEN_SINK_MAX_ROWS_PER_PAGE` rows fails the test. Each page has
`kitchen-sink-<page>.form.v3.json`, one
`kitchen-sink-<page>.option-source.<id>.v3.json` per source and
`kitchen-sink-<page>.state.v3.json` (values a case sets over
`initialRuntimeFormV2Values`, the sources shown as being retried, and the row
table). `derived_select` has no row: it is v2 only (`x-optionsFrom`).

`fixtures/visual-cases.v3.json` lists every runtime form visual case: the
kitchen sink pages (`components.runtime-form.kitchen-sink.<page>`) and each server-produced `<runtime>.form.v3.json` with its
`<runtime>.option-source.<source-id>.v3.json` fixtures (all produced by
`packages/server/src/services/runtimeFormV3Fixtures.test.ts`). A real form's
case starts at its initial values; `REAL_FORM_VISUAL_VALUES` sets values for
the forms whose fields only appear after a choice (written to
`<runtime>.visual-state.v3.json`), and a field still not drawn must be listed
in `REAL_FORM_HIDDEN_FIELDS` with a reason. A case may also capture one
choice field's list open: `REAL_FORM_PICKER_CASES` adds
`components.runtime-form.picker.<runtime>.<name>` cases (a real form at its
initial values) with

```json
"picker": { "field": "providerId", "query": "qwen" }
```

`field` is the key of the field the capture opens, as a person does (a tap);
`query` (optional) is typed into the list's search: web's combobox input, or
mobile's sheet search row (a list of more than ten options). A query must match
some options but not all (name, id, group or description; every term), and a
picker case is captured on one screen (no `capture.fullLength`). The capture
does the opening, not the page: web in
`packages/visual-testing/tests/react-provider.spec.ts`
(`openRuntimeFormPicker`), mobile in its emulator capture. Web
(`packages/web/visual-testing/RuntimeFormCases.tsx`) and mobile render the
cases from these files with their production field renderers, so a capture
difference is a renderer difference.

Rows live in `src/kitchenSink.ts`, keyed by field kind. Regenerate with
`pnpm --filter @botiverse/raft-runtime-form kitchen-sink:generate`;
`src/kitchenSink.test.ts` fails when a generated file is stale, when a kind has
no rows (or no exemption with a reason), when the kind x state matrix
(`KITCHEN_SINK_KIND_STATES`: each state required for a kind, or not applicable
with a reason) is incomplete or a kind's own rows miss a state it requires,
when a row is not in the state it claims under the reference state rules (visibility, validation error, source
status), when a state, a source status or an error code a v3 create form can
show is uncovered, when a create form names a source without a fixture, or when
a case is missing from `packages/visual-testing/shared/sharedCases.json`.

## Shared v2 fixtures

`fixtures/<runtime>.form.json` and `fixtures/<runtime>.edit.json` are the exact
bodies the server sends today for the v2 create form
(`GET /api/servers/:id/machines/:machineId/runtime-forms/v2/:runtimeId`) and for
editing (`GET /api/agents/:id/runtime-form`, with `values`; writeOnly fields are
never included). Web and mobile test their v2 parsing and form state against
these files instead of converting v1 samples themselves, so every client follows
one source.

`<runtime>.option-source.fallback.json` is the option-source body
(`…/runtime-forms/v2/:runtimeId/option-sources/model`) a live-probed runtime
(OpenCode, Kimi CLI) returns when the probe is not live; `gemini.option-source.json`
is Gemini's static list. The deprecated runtimes have only `.edit.json`.

Batch 3a adds `codex.form.json`, `codex.edit.json` (a stored custom model),
`grok.form.json` and `codex.option-source.{live,fallback,unavailable}.json`
(the model source with `option_source.status`; `unavailable` is the shape the
server builds when a probe fails and there is no bundled list, which Codex
always has today).

Batch 3b adds `claude.form.json`, `claude.edit.json` (a Custom provider; the
stored key is not in `values`), `cursor.form.json`, `cursor.edit.json` (a stored
custom model), `copilot.edit.json` (Copilot CLI is deprecated, so edit-only; a
stored custom model), `claude.option-source.provider.json` (the
static provider select), `claude.option-source.fallback.json` (Computer
offline), `claude.option-source.live.json` (Claude Code's own list, with
`unavailableOptions`), `cursor.option-source.fallback.json` (missing config) and
`copilot.option-source.live.json` (the declared static catalog).

Batch 4 covers external Pi CLI (`pi.form.json`, `pi.edit.json`,
`pi.edit.configured.json`, `pi.option-source.fallback.json`, using the
Computer's own Pi auth.json without an inline provider key) and Pi (Legacy SDK)
(`pi-sdk.edit.json` with a DeepSeek provider whose stored key is not in
`values`, `pi-sdk.option-source.provider.json`, and
`pi-sdk.option-source.provider-model.json`).

`capabilities.form.json` is the exception: a hand-written sample (not served by
any runtime) of a form that lists `requiredClientCapabilities`, for clients to
test the fallback rule against; `src/contract.test.ts` checks it against the
contract. `choices.form.json` with `choices.option-source.json` is the
hand-written `choice.labels` sample (label priority, a description, an unknown
key, a missing key); the contract test byte-locks both.

`packages/server/src/services/runtimeFormV2Fixtures.test.ts` keeps the
per-runtime files equal to the server's current output. When it goes red the server's v2 output changed:
regenerate with `UPDATE_RUNTIME_FORM_FIXTURES=1 pnpm --filter @botiverse/raft-server exec vitest run src/services/runtimeFormV2Fixtures.test.ts`
and treat the diff as a client-visible change. Clients that embed a copy (mobile
commonTest) record the source file's sha256 and check it against this directory.
