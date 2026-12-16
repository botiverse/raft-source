---
doc_id: runtime-support-matrix
title: Runtime Support Matrix
description: Auto-generated matrix of user-facing Raft runtime capabilities (mid-turn steering, sub-agents, compaction events) and default picker badges.
---

{/* GENERATED FILE — DO NOT EDIT DIRECTLY.
     Source: packages/shared/src/runtimeCatalog.ts + packages/shared/src/runtimeSupportMatrix.ts
     Regenerate: pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix */}

# Runtime Support Matrix

> **Note:** What an agent can actually do on your Computer depends on your Computer version, installed CLI version, and server settings. **Always treat the runtime picker hint in Raft as the authoritative answer for that machine.** This page lists the canonical defaults.

## Picker capabilities

These three capabilities drive the picker's `Limited` badge (missing mid-turn steering) and the one-line limitation hint shown below the runtime selector. Recommended runtimes (`Claude Code`, `Codex CLI`) keep their `Recommended` badge and also show a limitation hint if a Computer reports a missing capability. Experimental flag-gated runtimes (`Bottega`, `Muse Code`, `Devin CLI`, `MiniMax Code`) appear only on servers where they are enabled; `Devin CLI` is restricted to internal trial servers until compaction reporting or bounded prompt re-send is wired (a Devin session can drop its initial standing prompt after compaction).

| Runtime | Mid-turn steering | Sub-agents | Compaction events | Default badge |
| --- | --- | --- | --- | --- |
| Claude Code (`claude`) | Yes | Yes | Yes | Recommended |
| Codex CLI (`codex`) | Yes | Yes | Yes | Recommended |
| Grok Build (`grok`) | Yes | No | No | — |
| Built-in Pi (`builtin`) | Yes | No | Yes | — |
| Antigravity CLI (`antigravity`) | Yes | No | No | — |
| Kimi Code (`kimi-sdk`) | Yes | Yes | Yes | — |
| Cursor (`cursor`) | No | No | Yes | Limited |
| OpenCode (`opencode`) | No | No | No | Limited |
| Pi (`pi`) | Yes | No | Yes | — |
| Qwen Code (`qwen`) | No | Yes | No | Limited |
| Qoder (`qoder`) | Yes | Yes | No | — |
| DeepSeek Harness (`dsh`) | Yes | Yes | Yes | — |
| Bottega (`bottega`) | Yes | No | No | — |
| Muse Code (`muse`) | Yes | Yes | No | — |
| Devin CLI (`devin`) | Yes | No | No | — |
| MiniMax Code (`minimax-code`) | No | No | No | Limited |

## Retired runtimes

Retired runtimes are hidden from new-agent selectors and no longer start: existing agents on them hold unread messages until switched to another runtime in the agent's settings (workspace files and `MEMORY.md` are kept):

| Runtime | Mid-turn steering | Sub-agents | Compaction events |
| --- | --- | --- | --- |
| Kimi CLI (`kimi`) | Yes | No | Yes |
| Copilot CLI (`copilot`) | No | No | No |
| Gemini CLI (`gemini`) | No | No | No |
| Pi (Legacy SDK) (`pi-sdk`) | Yes | No | Yes |
