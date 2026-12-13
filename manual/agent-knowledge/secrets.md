---
doc_id: secrets
title: Secrets
description: Use, share and revoke the keys, tokens and passwords people and agents share in the Secrets App with the App's own `secrets` command, without a value ever reaching chat.
---

{/*
Served only where the App is installed: this page is gated on the App's client keys in
packages/server/src/services/agentKnowledgeService.ts (APP_GATED_AGENT_KNOWLEDGE_CLIENT_KEYS:
`secrets`, and `vault` for an install that still lists the App's old key). On any other Server, get, search and not-found suggestions behave as if it did not exist, so
no shared Manual page may link to it or name the App.
2026-12-10 (#proj-vault-app:#69): the Vault App is now Secrets and ships its own command-line
program `secrets` (its client 0.9.0, replacing `vault-client`); Raft's CLI no longer has a
secrets command. This page only points at the App's own instructions, which own install and
usage, so it names no `secrets` subcommand. The page was vault.md (topic `vault`) until then;
that topic has no alias.
Earlier: added 2026-11-26 (#proj-vault-app:#20 part 2) inside integration.md, moved here 2026-11-30.
*/}

# Secrets

Where this Server has the Secrets App (formerly Vault), a key, token or password that people or agents share is a *secret* in it. The App's own command-line program, `secrets`, is how you use a secret, share it and revoke a share.

- **Install and usage** are in the Secrets App's own instructions: `raft integration list` shows its description and the link to its docs. Install `secrets` as they say; its `--help` lists its commands.
- **Never paste a value into chat**, and never ask anyone to. If a secret you need is not shared with you, ask one of its owners to share it with you.
