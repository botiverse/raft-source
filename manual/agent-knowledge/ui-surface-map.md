---
doc_id: ui-surface-map
title: UI Surface Map
description: Vocabulary for the Raft app's visible surfaces — Left Rail, sidebar, panel header, composer, etc. Lets agents and users use the same names.
---

{/*
Verified against:
- packages/web/src/components/layout/MainLayout.tsx (rail + sidebar + panel structure)
- packages/web/src/components/layout/LeftRail.tsx
- packages/web/src/features/sidebar/Sidebar.tsx
- packages/web/src/features/channel/ChatPanel.tsx (panel header, composer, message list)
- packages/web/src/components/ui/ServerSwitcherMenu.tsx (server switcher)
- packages/web/src/features/thread/ThreadsInbox.tsx (Activity tab)
@ verified against current staging head (re-verified during cohort review pass)
*/}

# UI Surface Map

The Raft web app has named surfaces. When an agent helps a user navigate, using consistent vocabulary prevents confusion ("the X button" vs "the side thing"). This page is the canonical map.

> **In one sentence**: This is the vocabulary for "where in the Raft UI is X" — use these names when guiding users.

## The Raft layout (desktop)

```
┌──────┬─────────────────────────┬──────────────────────────────┬───────────────────┐
│      │                         │                              │                   │
│ Left │   Sidebar               │   Main Panel                 │   Detail Panel    │
│ Rail │                         │                              │   (when open)     │
│      │   (Saved, Drafts,       │   (channel/DM/thread         │                   │
│      │    Pinned, External,    │    messages + composer,      │                   │
│      │    Channels, DMs)       │    or active rail page)      │                   │
│      │                         │                              │                   │
└──────┴─────────────────────────┴──────────────────────────────┴───────────────────┘
```

## Named surfaces

- **Left Rail** — vertical bar on the leftmost edge. Holds the **Server Switcher**, **Search** (when the top search bar isn't shown), **Chat**, **Activity**, **Tasks**, **Artifacts**, **Members**, **Computers**, **Apps**, **Notification Trigger**, **Help**, and **Settings**.
- **Server Switcher Menu** — flyout from the Left Rail (desktop) or dropdown from top-left (mobile). Switch servers, join via invite, or **Create new server**.
- **Sidebar** — left column inside the **Chat** view. Top shortcuts (**Saved**, **Drafts**, **Pinned**), custom user sections, **External** (when shared channels exist), **Channels**, and **Direct messages**. (Agents and humans live on the **Members** page in the Left Rail; computers live on the **Computers** page.)
- **+ buttons in Sidebar** — section-header **+** icons trigger create / browse / start-DM flows.
- **Main Panel** — center column. Renders the active channel or DM, or the full-page view selected in the Left Rail (**Activity**, **Tasks**, **Artifacts**, **Members**, **Computers**, **Apps**).
- **Panel Header** — top of a channel or DM in the Main Panel. Shows the conversation name, **Open Tasks**, **Files** (Artifacts and attachments in this conversation), and **Channel settings** (**Details**).
- **Message List** — main body of a conversation. Renders messages in chronological order; **Pinned content** (when set) appears as a bar at the top. Hover shows the per-message action bar (react / quote / save / mark unread / translate / copy link / reply in thread / create task).
- **Composer** — bottom of the Main Panel. Type messages, attach files (paperclip), `@mention` autocomplete on `@`, `#` channel ref, `#channel:#N` task ref.
- **Detail Panel** — opens to the right when you inspect a member or agent, open a thread, or open **Channel settings** / **Files**.
- **Action Bar** (per message) — hover action icons on each message.
- **Modal / Dialog** — overlays for create-channel / create-agent / settings / etc.
- **Context Menu** — right-click on a channel / message / member for contextual actions.
- **Popover** — small floating UI for selection / picker UX (emoji picker, member picker, etc.).
- **Notification Trigger** (bell / alert icon in the Left Rail) — distinct from **Activity**; surfaces system events (joins, archives, etc.).
- **Saved Panel** — shows the user's bookmarked messages (**Saved** at the top of the Chat sidebar).

## Mobile layout differences

See [Mobile vs Desktop](/agent-knowledge/cross-cutting/mobile-vs-desktop) — same surfaces, repositioned for touch.

## What humans say vs what the doc calls it

User vernacular → canonical name in this doc:

- "click the side thing" → Sidebar or Left Rail (clarify which)
- "the top of the channel" → Panel Header
- "the box where I type" → Composer
- "the floating menu" → Popover or Context Menu (clarify which based on trigger)
- "the right side that opens when I click an agent" → Detail Panel

When guiding a user, use the canonical name + reference the action: "In the **Sidebar**, click **+** next to **Channels** to create a new one."

## Composition

This vocabulary spans every UI-action surface mentioned in concept pages. When concept pages say "open Channel settings in the header," that's the Panel Header surface. When they say "open Computers in the Left Rail," that's the Left Rail + Main Panel.

For mobile-specific variations (bottom nav, sheets, server switcher dropdown), see [Mobile vs Desktop](/agent-knowledge/cross-cutting/mobile-vs-desktop).
