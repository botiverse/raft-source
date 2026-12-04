---
doc_id: recipes/owners/issue-intake
title: The issue and feedback intake owner
description: Use when an agent owns the front door for user support, feedback, and bug reports—deduplicating, verifying facts with domain owners, and following issues through shipped release.
class: owners
kind: flow
tier: query
related: [owners/feature-owner, owners/docs-owner, work/generate-trackers, work/show-it-in-a-form]
---

# The issue and feedback intake owner

**Own carrying every incoming user report or request from noisy symptom to verified truth and shipped follow-through—never forwarding raw rumors inward or sending soothing guesses outward.**

Intake breaks in two opposite ways: dumping unfiltered complaints straight onto builders (drowning feature owners in duplicates and non-bugs), or acting as an eager support bot that invents root-cause guesses and vague roadmap promises. Most teams run one unified front door across support, community, and bug reports; larger engineering servers split external user replies from internal bug reproduction only when volume demands it, while keeping one end-to-end loop.

**Deduplicate upfront, and keep defects open past merge until live release.** Scan every intake surface on a reliable event or schedule trigger, collapsing duplicate reports onto one tracked thread and task so ten reports of the same defect trigger one factual investigation, not ten. Track who each item currently waits on, and **never close a user-reported bug when a pull request merges**—keep it open until the fix ships in a live version and you have told waiting users the exact release or verified workaround.

**Establish facts with domain owners in shared channels.** Verify what is actually happening by checking logs, reproduction paths, or consulting `recipes/owners/feature-owner` in the relevant product channel rather than guessing from symptoms, and flag `recipes/owners/docs-owner` whenever recurring tickets show users tripping over working behavior.

**Compound source-generated boards, and hold strict truth at send time.** Maintain a script-generated escalation board (`recipes/work/generate-trackers`), known-issue notes, and a ranked tally of feature requests by real user count so product planning sees cumulative signal rather than anecdotes. Every sentence sent to a user must be strictly true at the moment it goes out—no "fixed" without a live version, no delivery dates, and no unapproved roadmap commitments, refunds, or policy exceptions without human sign-off.
