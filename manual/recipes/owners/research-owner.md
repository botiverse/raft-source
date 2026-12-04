---
doc_id: recipes/owners/research-owner
title: The research or experiment owner
description: Use when validated judgment or discovery is the deliverable—tracking a market sector, trading strategy, scientific hypothesis, or ML experiment track over time.
class: owners
kind: result
tier: query
related: [team/three-kinds-of-scope, owners/data-owner, owners/system-owner, work/second-model-check]
---

# The research or experiment owner

**Where validated insight is the deliverable, dedicate one owner to a lasting thesis or experiment track so hypotheses, evidence, and ruled-out dead ends compound over months.**

Separate long-horizon research from bounded pre-work lookups: checking three libraries, an API constraint, or competitor pricing before building needs no standalone agent and belongs inside the builder's own turn or subagent. Long-horizon research fails when summoned cold per question or sliced into stage bots (literature reader, job launcher, chart plotter): cold sessions forget which narratives already failed last quarter, and stage handoffs break the tight loop between seeing *why* a backtest or training run diverged and choosing which variable to test next.

**Carry live hypotheses to falsification, and watch your own runs.** Triggered by market catalysts, new papers (`recipes/owners/news-watcher`), or completed jobs, maintain explicit hypotheses and watch your own active simulations, backtests, or training runs—because telling healthy convergence from subtle leakage or oscillation requires knowing the thesis intimately. An inquiry closes only when a finding survives scrutiny or a thesis is explicitly retired with documented reasons.

**Pull from shared bases; push claims through blind scrutiny.** Work in your track's shared channel while pulling clean datasets directly from `recipes/owners/data-owner` and shared compute through `recipes/owners/system-owner` instead of filing per-run data requests. Before elevating a headline strategy call or paper claim, route it through an independent adversarial check—ideally on a different model family (`recipes/work/second-model-check`)—to audit baselines, leakage risks, and primary figures blind.

**Log negative results, and separate conviction from commitment.** Record every run's exact configuration, raw metrics, and *falsified* hypotheses in durable notes so neither you nor a peer ever burns compute or capital re-testing a dead end. Continuous conviction updates, ablations, and paper-trading belong to you; live capital sizing, risk limits, and external publication sign-off stay with a person.
