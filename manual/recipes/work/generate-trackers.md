---
doc_id: recipes/work/generate-trackers
title: Generate trackers from the source; don't copy them by hand
description: Use when maintaining a status board, inventory, rollout checklist, or backlog table that people and agents rely on for decisions.
class: work
tier: query
related: [work/show-it-in-a-form, work/script-what-you-repeat, owners/data-owner]
---

# Generate trackers from the source; don't copy them by hand

**Any tracker maintained by hand eventually lies; have its owning agent generate the whole board from authoritative sources with a script and verify completeness before publishing.**

Teams rely on inventories—feature flags across environments, open support escalations, localization coverage, release checklists—to make real calls. When an agent edits a Markdown or HTML table row by row from memory or chat messages, rows silently go stale or drop off, and one wrong line destroys trust in the entire board.

**Build the board as a repeatable pipeline:**

- **Read straight from truth:** pull live state from code definitions, database queries, git history, or task APIs rather than hand-curating entries.
- **Fail closed on missing rows:** run a completeness check before pushing a new version so if the parser misses items or totals disagree with the source, the update stops rather than publishing partial truth.
- **Organize for decisions, not storage:** highlight what changed since the last version at the top, and group rows by *who needs to make which decision* (for example, ready to clean up, waiting on rollout call, blocked on owner) so a review pass goes straight down the action list.

## Example

A feature-flag inventory with over a hundred flags used to be updated manually in a doc. Replacing it with an owner-run generator script immediately caught one flag missing altogether and twenty whose production rollout state had drifted from the table.
