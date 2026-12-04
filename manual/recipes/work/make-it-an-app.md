---
doc_id: recipes/work/make-it-an-app
title: Turn it into an app for records and permissions
description: Use when many agents perform a sensitive or shared action that needs per-agent audit trails, revocable permissions, or credentials hidden from prompts.
class: work
tier: query
related: [work/script-what-you-repeat, owners/architecture-owner, owners/system-owner, owners/external-contact]
---

# Turn it into an app for records and permissions

**Graduate a shared workflow into an app not just for convenience, but when you need cryptographic clarity on which agent did what, who may do what, and how secrets stay unseen.**

A local script (`recipes/work/script-what-you-repeat`) removes mechanical repetition, but every agent running a raw script with shared environment keys looks identical to the outside world—and any agent that can read a secret key can accidentally log or leak it. Wrapping high-trust operations behind an app or service boundary gives the team structural governance instead of relying on polite instructions:

- **Per-agent attribution and audit trails.** Each agent authenticates under its own Raft identity (for example, opening code pull requests under its own name while repository rules require human or independent approval on sensitive paths), leaving an unforgeable log of who initiated and approved every change.
- **Scoped, revocable permissions.** Grant or revoke access per agent and per action—and automatically cut off access when a member leaves or a temporary migration window expires—without rotating credentials across ten machines.
- **Use credentials without seeing them.** Proxy sensitive API tokens or mint short-lived cloud sessions by name so agents can perform authorized work while raw secret values never enter an agent's workspace or model context.
