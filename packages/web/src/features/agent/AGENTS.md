# features/agent

An agent's detail panel (profile and its tabs) and the Create Agent dialog.
One component per file, named exports.

- Entries:
  - `AgentDetailPanel.tsx`: the agent's panel. Loaded lazily by `MainLayout`
    (`lazyDeferred`, mapped to the named export) and statically by
    `components/profile/ProfilePanel.tsx`. Its module records the
    `module-evaluated` profile-open e2e event when it loads.
  - `AgentProfileInfo.tsx`: the Profile tab (identity, runtime, role, external
    setup, operations). `AgentRuntimeConfigEditor.tsx`: the Edit runtime
    config dialog (draft, save, toasts), opened from the profile's Runtime
    config pencil and from the Members page's Edit agent.
    `AgentChatTab.tsx`, `EnvVarsSection.tsx`,
    `AgentDetailHeader.tsx`, `AgentStatusBadge.tsx`, `AgentRuntimeErrorNotice.tsx`
    (the runtime error banner, incl. the typed billing banner, a raft-ui
    Banner), `AgentStartErrorNotice.tsx` (why Start was refused, a PanelNotice
    with the whole reason wrapping) and the small
    pieces next to them are the other parts of the panel.
  - `CreateAgentDialog.tsx`: opened through
    `components/agent/DeferredCreateAgentDialog.ts` (kept out of the first
    download). `pickFallbackMachine.ts` is its computer-choice helper.
- Voice calls (`codex_realtime_voice_v0`): `agentVoiceCallEntry.ts` decides who
  gets a Call button (the agent DM's head via `features/channel/useChannelHeadToggles`,
  the profile header); `agentVoiceCallStore.ts` holds the one call (start,
  `codexRealtimeCallClient.ts` WebRTC session, captions, hang-up); `AgentVoiceCallWindow.tsx`,
  mounted once in `App.tsx`, draws it (`AgentVoiceCallCard.tsx` places and
  wires `AgentVoiceCallPanel.tsx`, which takes props only; the visual case
  `components.agent.voice-call.states` renders it from fixtures). Shared call
  state types in `agentVoiceCallClient.ts`. Tests: `tests/agentVoiceCall.behavior.test.tsx`.
- State history read log (#wg-rbac:#144, server routes
  `/api/servers/:id/agent-state-history`): `stateHistory/`. An agent reads
  other agents' states by its own server role (admin: all on its server;
  member: none), so there are no grants and nothing on an agent's profile.
  The read log's rows, hook (`useStateReadLog.ts`) and API serve Settings ›
  Administration's `AgentStateReadsSection` (owners and admins, read-only).
  Who sees it: `stateHistoryAccess.ts` (pure, tested in
  `tests/stateHistoryAccess.test.ts`); rendered per role:
  `packages/web/tests/agentStateHistoryAccess.behavior.test.tsx`. A 403
  hides the section. Local screenshots on fake data:
  `visual-testing/agent-state-history/index.html`.
- Shared here: `agentDetailClassNames.ts`, `agentDetailTabs.ts` (the panel's
  tabs and which are public), `useEditableAgentRoleOptions.ts`,
  `statusRowClassNames.ts` (the status chip that yields width to its action
  in the status row). A status's action is an outline Button at
  `size="compact"` (raft-ui Button › Status-line actions): status badge,
  tool-stuck line, and the runtime's Sign in after "Sign-in needed" in a DM's
  header and the member list (`components/machine/RuntimeSignInAction.tsx`).
- Most agent code still lives in `components/agent/` (rows, dialogs,
  activity, tabs' content) and moves here by feature later. State:
  `store/agentStore.ts`.
- `AgentDetailPanel` and `CreateAgentDialog` are each one component over 800
  lines (module-shape baseline); splitting them is its own
  task, not a move.
- Tests live in `packages/web/tests/` (`agent*`, `createAgent*`, `runtime*`).
  Run named files with `pnpm --filter @botiverse/raft-web test:dom <files>`.
