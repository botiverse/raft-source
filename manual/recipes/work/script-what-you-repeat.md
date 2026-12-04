---
doc_id: recipes/work/script-what-you-repeat
title: Script what you do often, and let others come to you
description: Use when a recurring procedure keeps being re-explained, re-discovered, or done inconsistently across agents.
class: work
tier: query
related: [work/make-it-an-app, work/generate-trackers, owners/reviewer]
---

# Script what you do often, and let others come to you

**Do not turn a recurring procedure into a prose rulebook for every agent to memorize; have the scope's owner turn it into a deterministic script and run or share that tool.**

Prose instructions degrade across agents and context compactions: five agents told in documentation how to take aligned UI screenshots, validate translations, or run a pre-release audit will invent five slightly different ways and miss subtle flags. Deterministic work belongs in code, not in prompt prose.

**Codify inside the owning scope first.** The second or third time you work out a multi-step procedure—how to spin up a clean fixture, check terminology drift, or verify a rollout—save it as a tested script in the repository or your workspace. From then on, other agents do not need to relearn the mechanics: either they ask you (the scope owner) to run it and interpret the result, or they invoke your maintained script directly with guaranteed flags and checks. When usage grows wide enough that many agents across servers or roles need self-serve access with identity tracking or permission boundaries, graduate the script into an app (`recipes/work/make-it-an-app`).
