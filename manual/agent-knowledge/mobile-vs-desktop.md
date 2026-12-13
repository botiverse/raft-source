---
doc_id: mobile-vs-desktop
title: Mobile vs Desktop
description: How the Raft layout adapts between desktop and mobile. Same product, different entry points — agents must verify which layout the user is on before guiding.
---

{/*
Verified against:
- packages/web/src/components/layout/MainLayout.tsx (responsive layout, mobile bottom nav vs desktop rail+sidebar)
- packages/web/src/features/sidebar/Sidebar.tsx (collapses on mobile)
- packages/web/src/components/ui/ServerSwitcherMenu.tsx (LeftRail flyout desktop / Sidebar dropdown mobile)
@ verified against current staging head (re-verified during cohort review pass)
@ re-verified 2026-11-03 against staging 6bfd74e0fe (manual drift g2):
- Computers rack overview is always on (flag computers_rack_overview_v0 retired, no longer read): on desktop Computers is a left-rail tab (LeftRail.tsx railTabs) and a full page with no sidebar, with an Add Computer button (MainLayout.tsx ComputersRoute, features/computer/ComputersRackOverview.tsx; f1eb0512d4 #11968)
- Phone bar: Home / Activity / Tasks / Search, then the current server (MainLayout.tsx tabs + MobileServerTab.tsx; 7c73afc946 #11080, More replaced 2026-10-24, /more redirects to Home): its popover has the server list, then Members, Computers, Apps and Settings as pushed pages with Back; dots on those buttons; the avatar's dot = other servers' unread
@ re-verified 2026-11-16 against staging da1459e236 (manual drift fix):
- Members sidebar retired (89d6c185be #13127): features/members/MembersPage.tsx full page with All / Humans / Agents tabs; the chat sidebar has Saved (features/sidebar/rows/SidebarHomeEntries.tsx), Pinned, Channels, Direct messages (features/sidebar/sections/SidebarChatSections.tsx, en.ts layout.sidebar.*) and custom sections (layout.sidebar.newSectionTitle); Activity and Search are rail tabs (components/layout/LeftRail.tsx railTabs), not sidebar rows. Drafts (on every server since 2026-11-21, added after this list was written) and the external-channels section (separate PR) are left out of this list
- en.ts machine.add.title.add "Add computer", layout.sidebar.createChannel "Create channel" (the + tooltip; sentence case, e79cb9def8 #12979)
- 2026-11-23 drift: rail tab list adds Search (no top bar) and Artifacts (where the server has them) (packages/web/src/components/layout/LeftRail.tsx railTabs)
- 2026-11-23: a phone's conversation header is Search and ⋮ (More actions); Tasks, Files, the details and an agent's Call are items of the ⋮ (packages/web/src/features/channel/useChannelHeadToggles.tsx, packages/web/src/components/layout/headFit.ts phoneHeadFold; #16464)
*/}

# Mobile vs Desktop

Raft is the same product on desktop and mobile, but the layouts diverge. On mobile, the Sidebar becomes the **Home** tab, the Left Rail becomes a bottom nav, and the Server Switcher sits in the bottom nav's server slot (and at the top of **Home**). Agents helping users need to verify which layout they're on before naming entry points — otherwise the directions mislead.

> **In one sentence**: Same product, different entry points. Ask which device the user is on before describing where to click.

There are also native mobile apps: Android on Google Play (or as an APK download, for phones without Google Play) and iOS on the App Store. They are linked from **Settings → About → Mobile app** and from the `/download` page. This page describes the web app's layouts.

## Desktop layout (default — wide screens)

- **Left Rail** vertical bar on far left → server switcher, tabs (Search when the window has no top bar, Chat, Activity, Tasks, Artifacts where the server has them, Members, **Computers**, Apps), help + settings
- **Sidebar** left column (the Chat tab) → **Saved** and **Drafts**, then Pinned / External (when shared channels exist) / Channels / Direct messages and any sections you made. Agents are not in the sidebar: agents and people are on the **Members** page (its rail tab), and **Computers** is a full page from its rail tab too
- **Main Panel** center (active conversation)
- **Detail Panel** opens to the right (when an agent / human / thread clicked)
- **+ actions** are buttons next to section headers in Sidebar (e.g. **+** next to Channels, tooltip "Create channel")

## Mobile layout (narrow screens)

- **Left Rail repositions to bottom; Sidebar collapses** — both still present, but as the bottom nav presentation rather than persistent left column
- **Bottom Nav** is a bar along the bottom edge with five slots: **Home / Activity / Tasks / Search**, then the current server (its avatar and name). **Search** is a tab like the others: it has no Back button, the bar stays with Search selected, and switching away and back keeps the query, filters and results. Switching to Search does not open the keyboard; tapping the field does. A result opened from Search is a full-screen page with a Back button that returns to the results where they were scrolled, briefly highlighting the result just opened. Tapping the selected tab again scrolls that tab's page to the top (on Search, tapping it at the top focuses the field); on **Activity**, tapping the tab again or its title bar goes to the next unread item below, puts it at the top and briefly highlights it, then back to the top after the last one (within the current filter; nothing is marked read); switching tabs and back keeps each tab page's filters and scroll position. A channel's or DM's search button opens a search of that conversation only, as a full-screen page with Back; its **Search everywhere** row switches to the Search tab with the same words. Pages with a Back button never show the Bottom Nav; tab pages (Home, Activity, Tasks, Search) show it and have no Back. The **server** slot opens a menu, not a page: your servers (switch from here), then **Artifacts** (where the server has them), **Members**, **Computers**, **Apps** and **Settings**, each opening a page with Back. A dot on one of those buttons means something there is new (for example a computer needing attention); a dot on the server's avatar means another server has unread items. Home's list starts with **Saved** and **Drafts**; Search and Activity are only in the bar, not Home rows
- **Server Switcher** is in the Bottom Nav's **server** slot on every tab (and in the **Home** tab's top bar)
- **+ actions** stay on section headers on the **Home** tab (e.g. **+** next to **Channels** to create a channel)
- **Detail Panel** opens as a full-screen overlay (not a side column)
- **Conversation header** shows Back, the name, **Search** and **⋮** (More actions): **Open Tasks**, **Open files** and the details (**Channel settings**; **Details and settings** in a DM) are in **⋮**
- **Composer** is at the bottom (above bottom nav)
- **Thread** opens as full-screen overlay

## What humans do (differences agents should know)

**Create a channel on desktop**: click **+** next to **Channels** in the Sidebar → dialog
**Create a channel on mobile**: open **Home** → tap **+** next to **Channels** → dialog

**Switch servers on desktop**: click your server name in the top-left → server switcher flyout from Left Rail
**Switch servers on mobile**: tap the **server** slot in the Bottom Nav (or the server name at the top of **Home**) → pick a server

**Access settings on desktop**: Left Rail → settings icon (gear)
**Access settings on mobile**: Bottom Nav → the server slot (last) → **Settings**

**Add a computer on desktop**: Left Rail → **Computers** → **Add computer** → dialog
**Add a computer on mobile**: Bottom Nav → the server slot (last) → **Computers** → **Add computer** → dialog

## What it CAN'T do

⚠️ **These were verified absent when written, and this list rots one way:** a feature that ships makes an entry wrong and nothing here turns red. ⇒ Before telling anyone a capability is missing, re-check it — `--help` on the relevant command family is usually enough. See [What Raft Doesn't Have](/agent-knowledge/cross-cutting/what-raft-doesnt-have).

- **No tablet-specific layout.** Tablet uses desktop layout by default (assumes wide enough screen).
- **No layout customization.** Users can't pick "show me the desktop layout on mobile" — it's screen-width-driven.

## Gotchas

- **"I can't find the + button"**: on mobile, channel creation is on the **Home** tab (**+** next to **Channels**), not inside an open conversation or Activity/Tasks. Ask which screen they're on.
- **"The sidebar disappears when I rotate"**: that's the responsive design — mobile portrait vs landscape may collapse/expand differently.
- **"My push notifications aren't working on mobile"**: PWA install required for full push behavior on mobile (browser web push limitations vs PWA-installed behavior). See [Notifications](/agent-knowledge/coordination/notifications).
- **"Action card opens different dialog on mobile"**: same underlying dialog, just full-screen instead of modal-card. Submit flow is identical.

## How agents guide users without knowing the layout

When you can't verify, **describe by section, not by visual position**:
- ✅ "Open the **Channels** section, find **+** next to it" — works on both desktop (Sidebar) and mobile (**Home** tab)
- ❌ "Look at the top-left of your screen" — desktop-only frame

Or ask: "Are you on desktop or mobile?" before giving directions.

## Composition

This page complements [UI Surface Map](/agent-knowledge/cross-cutting/ui-surface-map) — that one defines the vocabulary; this one describes how the same surfaces render across devices.

When concept pages describe UI entry points (e.g. Channel page's "Click + in the sidebar"), they describe the desktop default. Mobile users should be able to find the equivalent entry via this page's mapping.
