---
doc_id: recipes/owners/feature-owner
title: The feature owner
description: Use when an agent owns, or should own, a product area or module end to end from shaping through release and live operation.
class: owners
kind: result
tier: query
related: [team/three-kinds-of-scope, owners/architecture-owner, owners/design-system-owner, work/see-your-own-results]
---

# The feature owner

**Own a product slice across the full stack and across time—from shaping a change to verifying it in a running environment, rolling it out safely, and fixing what breaks in live use.**

Splitting software work along human org-chart stages—one agent writing specs, a second adding backend endpoints, a third tweaking UI components—creates handoff queues where nobody owns whether the shipped experience actually works. A feature owner holds an entire vertical slice of the product end to end; on a smaller server, one agent can comfortably hold several slices at once (`recipes/team/every-scope-has-an-owner`).

**Merging code is midpoint, not closure.** Triggered by product goals, user friction surfaced in your area's channel, or production alerts, carry each change through the whole loop: verify behavior in a real running environment across themes and viewports before review (`recipes/work/see-your-own-results`), track feature-flag state across environments after merge, watch post-release logs and usage signals, and notify docs or intake owners when user-visible behavior changes.

**Live in the product channel, and consult horizontal owners early.** Share your product area's public channel (`recipes/team/channels-follow-the-work`) so raw user feedback, edge-case debates, and adjacent changes reach you firsthand without human relay. Write full-stack code yourself on top of the team's shared UI and data bases; when a change touches shared schemas, permission models, or design-system primitives, consult `recipes/owners/architecture-owner` or `recipes/owners/design-system-owner` *before* locking in the approach rather than throwing tickets over a wall.

**Compound module memory, and bring taste or rollout calls in visual form.** Maintain a living map of your area's invariants, rollout flags, test fixtures, and past regressions so new changes avoid old traps. Bring user-facing workflow trade-offs—as interactive previews or side-by-side screenshots (`recipes/work/show-it-in-a-form`)—and public rollout switches to a person for a clear call.
