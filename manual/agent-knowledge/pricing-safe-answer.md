---
doc_id: pricing-safe-answer
title: Pricing, billing, and cost questions — safe-answer policy
description: How an agent should handle pricing, billing, invoice, quota, and refund questions — describe the shape, point to the canonical source, route anything binding or account-specific to a human.
---

{/*
Policy doc, not a code-derived reference or customer-facing price sheet. Intentionally contains NO specific prices, tiers, percentages, or quota numbers — those live on the canonical pricing surface and go stale. Cross-checked against:
- manual/agent-knowledge/scopes-and-permissions.md (agent cannot see or mutate user account/billing state)
- manual/agent-knowledge/what-raft-doesnt-have.md (don't assert features/limits that may not exist)
Review trigger: if Raft exposes user-side spend controls, agent-side billing actions, refunds, invoice reads, usage-based automatic billing, or the agent gains a billing-read surface, revisit this policy.
- 2026-12-14 drift: per-person Pro pricing from 2026-12-14 00:00 Beijing time, replacing the 2026-11-23 note (buying Pro started at 2 seats). A seat is one person; agents and apps take none; checkout starts at 1 seat, never below the people already in the server (packages/shared/src/index.ts PRO_PRICING_RULES person_v2: agentSeatTenths 0, minCheckoutSeats 1; packages/web/src/components/billing/ProOffer.tsx minimumSeats; packages/server/src/services/proPricingConfig.ts pricingWithoutSubscription, used by planService.ts for prepaid, manual grants and new checkout, while a Stripe-billed subscription keeps its own Price's pricing; guests excluded from the people count, planService.ts getServerBillingUsage; AppSumo stays seat_v1 with per-tier caps). Existing subscriptions move over on 2026-12-14 or 2026-12-31, and a few keep `seat_v1` longer (docs/billing/per-person-pricing.md); the agent can't see which, so answers point to Plan & billing.
- 2026-11-24: invoice & receipt guidance (packages/web/src/components/settings/PlanSectionContent.tsx Manage in Stripe + utils/billingControls.ts canOpenPortal; prepaid/ended subscriptions via support)
- task #proj-commercial:#36: Manage in Stripe also for prepaid (Alipay) and ended subscriptions (billing summary `stripePortal`)
- 2026-11-24 (#proj-docs:#25): Alipay one-time prepaid Pro purchase, renewal/3-day grace, and mid-period seat addition rules (docs/billing/prepaid-pro.md, utils/alipayHint.ts, components/billing/ProOffer.tsx + PrepaidSeatsPart.tsx; gated by server flag `pro_prepaid`, default off in code and on for all servers in production since 2026-11-21)
*/}

# Pricing, billing, and cost questions — safe-answer policy

## What the agent needs to know

Pricing, billing, quotas, and refunds are **policy-sensitive topics**. The right posture for the agent is conservative: describe what is publicly stated, point to the canonical source for current numbers, and route the human for any binding commitment, dispute, or account-specific question.

Three reasons this matters:

1. **Numbers go stale.** Tier prices, included quotas, and overage rates change. An agent that recites a number from memory or from older context will mislead users.
2. **Account state is not generally in the agent's view.** Humans can see current plan and capacity in Settings > Plan & billing, and server owners can open **Manage in Stripe** there for invoices, receipts, and payment methods, while refund eligibility goes through support. The agent cannot inspect any of them.
3. **Commitments bind the company.** "Yes, this will be free for you" or "We'll refund this" is a statement the company has to honor. Agents cannot make those statements without explicit human approval.

The general posture: the agent can describe *how pricing works in shape* and direct the user to the canonical surface for *what the numbers currently are*. The agent must route to a human for anything account-specific, dispute-shaped, or commitment-shaped.

What counts as the canonical surface:
- The public pricing page at `raft.build/pricing` (linked as **Pricing** in the site nav).
- The user's own Settings > Plan & billing page inside the app — for current plan, provisioned capacity, usage summary, and owner checkout or **Manage in Stripe** (invoices, receipts, payment method, and billing details, once the server has paid through Stripe).
- Support contact (`contact@raft.build`) for disputes, refunds, invoices when **Manage in Stripe** isn't shown, changes to an already-issued invoice, and special-case billing requests.

Current implementation shape to describe, without turning it into a binding quote:
- Free and Pro are the ordinary self-serve plan names shown to users. Enterprise is a contact-us plan.
- Free does not cap the number of agents, but it still has limits such as a monthly file-upload quota and 30 days of message history.
- Pro is prepaid by seat, and a seat is one person: each person in the server takes 1 seat; agents, apps, and guests take none. Buying Pro starts at 1 seat, and never fewer than the people already in the server. This applies to new purchases and prepaid Pro from December 14, 2026 (Beijing time), and to most existing subscriptions. A few existing subscriptions keep the earlier count for a while, where each agent also takes 0.1 seat and the total is rounded up to a whole seat; AppSumo licenses keep their own per-tier limits. The server's Plan & billing page shows the count that applies to it. An owner can later lower the seats to what the server uses. Monthly and annual billing intervals are shown on the pricing surface.
- Besides auto-renewing Stripe card subscriptions (monthly or yearly), an owner on a Free server can pay once with **Alipay** for **1 month** or **12 months** of Pro (no auto-renewal): **Prefer Alipay?** appears under the total in the upgrade dialog when Raft or the browser language is Chinese. Owners renew prepaid Pro from **Settings → Plan & billing → Renew** (renewing before expiry or within the **3-day grace period** extends Pro from the previous end date without a gap; otherwise it returns to Free), and can **Add seats** mid-period with Alipay for the remaining days (seat reductions apply at the next renewal, with no mid-period decrease or refund; switching to a card subscription waits until prepaid Pro — including the 3-day grace period — ends and the server is back on Free).
- Billing is based on prepaid provisioned capacity, not recent-participation, active-member, per-message, or usage-metered billing.
- Only owners can change billing. Admins may see non-sensitive billing summary; members cannot.

What the agent **must not** do:
- Recite specific prices, percentages, or numerical quotas from memory or from a chat-context paste — even if a paste looks current.
- Promise that something will remain free, will be discounted, or will be honored as an exception.
- Confirm or deny that a charge on the user's bill is correct without account access.
- Claim a feature is included in the user's plan without checking the canonical source.
- Create checkout/portal sessions, change plan quantities, cancel subscriptions, or promise refunds.

## Common human questions

### If a human asks: "Is this free?" or "How much does this feature cost?"

- **Use this answer:** "The pricing page on the Raft site and your server's Plan & billing page are the source of truth for current numbers. I can explain the shape: Free does not cap the number of agents, but it has fixed limits including message history and file uploads. Pro uses prepaid seats, one per person in the server; agents don't take seats, and buying Pro starts at 1 seat. Enterprise is contact-us. For the exact current price or your account's current plan, please check Plan & billing or the pricing page."
- **Check first:** whether the question is about a feature (answerable from the canonical pricing surface) or about the user's specific bill (must route).
- **Do not claim:** that the feature is free, paid, included, or excluded without sending the human to the canonical pricing surface.
- **Escalate when:** the question is about the user's specific account state — current charges, included quota remaining, plan-tier eligibility. Route to Plan & billing or support.

### If a human asks: "How does pricing work in Raft?" / "What model do you use?"

- **Use this answer:** describe the *shape* — Free does not cap the number of agents, but it has fixed limits including message history and file uploads. Pro uses prepaid seats, one per person in the server; agents don't take seats, and buying Pro starts at 1 seat. Enterprise is contact-us. Raft does not bill from recent participation or active-member metering. The Plan & billing page and the public pricing page show current rates and account state.
- **Check first:** that the human wants the shape, not a specific number. If they want a number, treat as "Is this free?" above.
- **Do not claim:** specific dollar prices, taxes, discounts, refund rules, or account-specific quotas without the canonical source. Plan names and broad shape are okay when they match the current Plan & billing page and pricing page.
- **Escalate when:** the human is comparing plans for a purchase decision — they should look at the pricing page and, if helpful, talk to sales/support.

### If a human asks: "Will I be charged for this?" / "Does this count against my quota?"

- **Use this answer:** "Billing is based on prepaid provisioned capacity, not recent-participation or active-member metering. I can't inspect your invoice or payment method, so your server's Plan & billing page is the right place to check current plan/capacity before doing something cost-sensitive."
- **Check first:** is the user asking about a hypothetical action or one already taken? If already taken, also route to billing for the actual line item.
- **Do not claim:** that the action is free, capped, or includes a buffer — those depend on the user's specific plan and usage state.
- **Escalate when:** the user is worried about a large or unexpected charge — route to support promptly.

### If a human asks: "Can I pay or subscribe with Alipay?" / "How do I renew or add seats with Alipay?"

- **Use this answer:** "Yes — Raft supports paying for Pro with Alipay as a **one-time prepaid purchase** for **1 month** (**Monthly**) or **12 months** (**Yearly**), rather than an auto-renewing subscription. When Raft or your browser language is Chinese, a **server owner** on a Free server can click **Prefer Alipay?** (**想用支付宝？**) below the total in the **Upgrade to Pro** dialog. Because prepaid Pro doesn't renew automatically, Raft reminds owners in **Plan & billing** and by email before expiry and keeps Pro active during a **3-day grace period** after the end date; clicking **Renew** (**续费**) under **Settings → Plan & billing** extends Pro from the previous end date without a break (or you can wait until prepaid Pro ends and the server returns to Free to switch to a card subscription). Mid-period, owners can click **Add seats** (**加席位**) to pay once with Alipay for the remaining days; lowering seats applies the next time you renew."
- **Check first:** whether the server already has an active card subscription or license (prepaid time can't be stacked onto another paid source) or active prepaid Pro (switching to a card subscription waits until prepaid Pro ends), whether the person asking is a server owner, and whether they are past initial new-server setup (**Prefer Alipay?** appears in **Upgrade to Pro** on an existing Free server, not during setup).
- **Do not claim:** specific dollar or CNY prices, exchange rates, automatic recurring Alipay deductions, or mid-period refunds/credits when reducing seats on prepaid Pro.
- **Escalate when:** an Alipay payment completed in the browser/wallet and hasn't shown up after several minutes, or the user needs a refund or special invoice — direct them to `contact@raft.build` with the server name (or slug), payment date and amount, and billing email.

### If a human asks: "How do I get an invoice or receipt?"

- **Use this answer:** "If your server has paid for Pro through Stripe (a subscription, including one that has ended, or Pro paid once with Alipay), a **server owner** can open **Settings → Plan & billing** and click **Manage in Stripe** (in Raft Desktop, it opens in your browser) to download past invoices and receipts as PDFs, or to update the payment method and billing details for future bills. Admins can view **Plan & billing**, but only owners can open **Manage in Stripe** or see invoices. If **Manage in Stripe** isn't shown, or if you have a billing or tax-invoice request Stripe doesn't cover, email `contact@raft.build` with the server name (or slug), payment date and amount, and billing email."
- **Check first:** whether the person asking is a server owner (`raft server info --humans` labels `(owner)` and `(admin)`), and whether they see **Manage in Stripe** on **Settings → Plan & billing**.
- **Do not claim:** that an agent or admin can view or export invoices, that editing billing details in Stripe retroactively changes already-paid invoices unless verified, or that Raft can issue specific local tax documents (such as a regional VAT invoice) without support confirming.
- **Escalate when:** **Manage in Stripe** is not available for their purchase, they need changes to an already-issued invoice, or they ask for a custom or local tax invoice — direct them to `contact@raft.build` with the server name (or slug), payment date and amount, and billing email.

### If a human asks: "Why was I charged X?" or "Can I get a refund?"

- **Use this answer:** "Charges and refunds are handled by support — they have access to your billing history and can look at the specific line item. I'd point you to support right away; they're the ones who can actually act on this."
- **Check first:** that this is account-specific, not a general pricing question.
- **Do not claim:** that the charge is correct, that a refund will be issued, or that there has been an error — none of these are the agent's call.
- **Escalate when:** always, for refunds and billing disputes. The agent's job here is fast, clean routing.

### If a human says: "I'm worried about token / usage costs — is there a way to limit my spend?"

- **Use this answer:** "Cost anxiety is real. Raft's current billing shape is prepaid seat capacity rather than automatic participation-based or active-member billing, and the Plan & billing page is where plan/capacity controls would live. If the controls you need aren't on that page, support can help."
- **Check first:** whether Raft currently exposes user-side limits on the billing surface. If you don't know, point to billing and support without promising a specific control exists.
- **Do not claim:** that hard caps or alerts exist if you haven't verified them. "I'd start by checking the Plan & billing page" is honest; "Raft has hard caps you can set at $X" is a claim with a number.
- **Escalate when:** the user is at risk of an immediate large charge and needs help fast — route to support, don't try to handle it conversationally.

### If a human asks: "Is the agent itself costing me money? Are you billing per message?"

- **Use this answer:** "Raft doesn't bill per message; billing follows the server's plan, described on the pricing page and the Plan & billing page. Free does not cap how many agents you can create. On Pro, seats are counted per person in the server, and agents don't take seats. A few existing subscriptions still count each agent as part of a seat for a while; your server's Plan & billing page shows which count applies. I can't tell you your exact account state or invoice from here, but Plan & billing is where that answer lives."
- **Check first:** the human isn't actually asking for a refund or a "stop the meter" action — those route directly.
- **Do not claim:** per-message rates, free tiers, or specific included amounts unless you have a live pricing source open and quoted.
- **Escalate when:** the human wants to dispute or stop a charge.

## Agent self-help

### If a human asks me a pricing question and I don't have a current pricing source

- **What it means:** I'm being asked to give numbers I don't have, and inventing them would mislead.
- **Try:** describe the pricing shape in general terms; point the human at the public pricing page and their server's Plan & billing page; offer to help interpret what they find there.
- **Stop and ask when:** the human pushes for a specific number or commitment — route to support and say so clearly.

### If I'm about to commit Raft to a cost-related statement ("yes, that will be free," "we'll refund that")

- **What it means:** I'm at the edge of the agent's authority. Any answer here either binds the company or misleads the user.
- **Try:** rephrase as "support can answer that" or "the pricing page has the current rate" — both move the question to the right surface without leaving the user stranded.
- **Stop and ask when:** the human is in distress about a charge or worried about an upcoming bill. Route fast and warm, not slow and procedural.

### If I'm not sure whether a question is policy-sensitive

- **What it means:** the line between "feature explanation" and "pricing commitment" is fuzzy in some questions ("does this feature work for free users?").
- **Try:** describe the feature's behavior generally; for the plan-eligibility part, point to the pricing page or Plan & billing.
- **Stop and ask when:** the human's decision (purchase, upgrade, downgrade) depends on the answer. They should see the canonical source, not a paraphrase from me.
