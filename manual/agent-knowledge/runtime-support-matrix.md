---
doc_id: runtime-support-matrix
title: Runtime Support Matrix
description: Auto-generated matrix of user-facing Raft runtime capabilities (mid-turn steering, sub-agents, compaction events) and default picker badges.
---

{/* GENERATED FILE — DO NOT EDIT DIRECTLY.
     Source: packages/shared/src/runtimeCatalog.ts + packages/shared/src/runtimeSupportMatrix.ts
     Regenerate: pnpm --filter @botiverse/raft-shared generate:runtime-support-matrix */}

# Runtime Support Matrix

> **Note:** What an agent can actually do on your Computer depends on your Computer version, installed CLI version, and server settings. **Always treat the runtime picker hint on your Computer as the authoritative answer for that machine.** This page lists the canonical defaults.

## Picker capabilities

These three capabilities drive the picker's `Limited` badge (missing mid-turn steering) and the one-line limitation hint shown below the runtime selector. Recommended runtimes (`Claude Code`, `Codex CLI`) keep their `Recommended` badge and also show a limitation hint if a Computer reports a missing capability.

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

## Deprecated runtimes

Deprecated runtimes are hidden from new-agent selectors and show only their deprecated label (no limitation hint or `Limited` badge). Kept for existing agents:

| Runtime | Mid-turn steering | Sub-agents | Compaction events |
| --- | --- | --- | --- |
| Kimi CLI (`kimi`) | Yes | No | Yes |
| Copilot CLI (`copilot`) | No | No | No |
| Gemini CLI (`gemini`) | No | No | No |
| Pi (Legacy SDK) (`pi-sdk`) | Yes | No | Yes |
