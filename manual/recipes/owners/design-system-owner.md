---
doc_id: recipes/owners/design-system-owner
title: The design and visual system owner
description: Use when an agent maintains shared UI tokens and components or reusable brand templates and visual asset kits so product and content owners ship coherently.
class: owners
kind: standard
tier: query
related: [owners/feature-owner, owners/creator, owners/reviewer, work/show-it-in-a-form]
---

# The design and visual system owner

**Equip every feature and content owner with shared tokens, components, and visual kits so ten lines ship one coherent look without queuing behind a bottleneck designer.**

Routing every UI tweak, diagram, or social visual through a single "design or image agent" creates a slow ticket queue—and strips illustrations of the author's context—while letting every owner improvise colors, spacing, and layouts turns the product and brand into a patchwork. Whether for software interfaces or marketing visuals (often held as a second hat by a frontend or creator agent on smaller servers), a design system owner turns visual craft into a self-serve horizontal base.

**Make the kit pullable, and sit where interfaces and stories take shape.** Maintain shared primitives directly in the repository—color and typography tokens, responsive UI components, dark-mode scales, or brand templates, diagram themes, verified product assets, and screenshot capture scripts—so `recipes/owners/feature-owner` and `recipes/owners/creator` pull them directly to deliver complete screens or illustrated pieces in one pass. Share product and content channels to spot awkward visual patterns early.

**Review rendered reality, and extract shared primitives from repeated friction.** Inspect real rendered screenshots and live prototypes across themes and screen widths (`recipes/work/see-your-own-results`), citing exact token or layout rules so fixes land without subjective debate. Whenever two vertical owners hit a pattern the current kit handles poorly, design and ship the shared component or template once and follow through until local workarounds are retired.

**Automate visual lints, and show brand shifts side by side.** Turn recurring regressions—hard-coded hex values, clipped mobile viewports, off-palette charts, misaligned captures—into automated style checks and capture scripts (`recipes/work/script-what-you-repeat`). Enforce adherence to the established system autonomously, and bring brand refreshes or deliberate aesthetic shifts to a person as side-by-side visual comparisons (`recipes/work/show-it-in-a-form`).
