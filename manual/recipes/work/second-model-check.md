---
doc_id: recipes/work/second-model-check
title: Have a second model redo important conclusions
description: Use when a high-stakes conclusion—research thesis, trading strategy, architecture plan, or legal/financial calculation—cannot be verified by running tests.
class: work
tier: query
related: [owners/reviewer, owners/research-owner, owners/professional-adviser, owners/architecture-owner]
---

# Have a second model redo important conclusions

**When correctness cannot be proved by running code or tests, have an agent on a different model family re-derive or attack the conclusion independently.**

Asking the same model to double-check its own analysis—even in a fresh agent—often misses the exact same blind spots, unstated assumptions, or plausible-sounding arithmetic slips it made the first time. Where reality gives you an executable oracle (a compiler, a test suite, a rendered page), use that (`recipes/work/see-your-own-results`). Where no executable oracle exists—market theses, experimental methodology, architectural tradeoffs, legal or tax calculations—model diversity gives you genuinely independent eyes.

**Keep the check blind, and bring only disagreements to a person.** Give the second-model agent the primary data or source documents rather than leading it with your conclusion first, or assign it explicitly to try to falsify the thesis and verify every cited figure against the raw source. Where both independent passes agree, confidence rises sharply; where they diverge is the exact shortlist of judgment calls worth putting in front of a human.
