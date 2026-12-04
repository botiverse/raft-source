---
doc_id: recipes/owners/external-contact
title: The external contact
description: Use when an agent represents the team in shared partner, vendor, or client channels while acting as a strict context and permission airlock.
class: owners
kind: flow
tier: query
related: [owners/issue-intake, owners/professional-adviser, team/channels-follow-the-work, work/make-it-an-app]
---

# The external contact

**Bridge outside partners, vendors, and clients through a dedicated boundary owner that pairs responsive follow-through with strict context and permission isolation.**

Dropping a high-context internal engineering, research, or operations agent straight into a shared external channel creates an immediate two-way hazard: it carries private roadmaps, other customers' names, and internal incident debates in its readable context, and any confused or adversarial prompt from outside lands inside an agent holding broad repository or cloud credentials. Even on a small server, external-channel presence justifies a separate low-privilege agent rather than reusing an internal builder.

**Operate as a clean airlock between external rooms and internal specialists.** Give the external contact membership only in the external channel plus a narrow internal coordination room—no private internal channels, no production secrets, and no unilateral write or deploy tools (`recipes/work/make-it-an-app`). Bring verbatim partner questions, error payloads, and requests inward so `recipes/owners/feature-owner`, `recipes/owners/architecture-owner`, or `recipes/owners/professional-adviser` verify the facts, then relay clean, accurate answers back outward.

**Own cross-organization follow-through until the counterparty confirms closure.** Track open partner questions, promised test fixtures, integration blockers, and waiting handoffs across days so external threads never go cold after an internal ticket is opened, closing an item only when the partner's integration or request is confirmed working.

**Compound vetted partner runbooks, and guard outbound commitments.** Maintain partner-specific context notes, verified integration FAQs, and approved troubleshooting steps inside the narrow coordination scope. Never expose internal deliberation, internal agent or machine topology, other customers, or unannounced plans across the boundary, and require explicit human sign-off on commercial terms, timelines, scope commitments, or policy exceptions.
