import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";

/**
 * raft-design's optical alignment audit (scripts/align-audit.mjs,
 * design/foundations/alignment.md#checking-alignment) on the cases this suite
 * renders. Off unless SLOCK_ALIGN_AUDIT names a raft-design checkout: then each
 * case is drawn in raft-design's pinned fonts (design/fonts) and, after its
 * capture, every row in it is measured into <checkout>/align-audit/slock. The
 * measuring code stays in raft-design; this file only hands it the page.
 */
const checkout = process.env.SLOCK_ALIGN_AUDIT ? resolve(process.env.SLOCK_ALIGN_AUDIT) : null;

export const alignAuditEnabled = checkout !== null;

type AlignAudit = {
  AUDIT_ROOT: string;
  routePinnedFonts(page: Page, options: { onFont?: (url: URL) => void }): Promise<void>;
  auditPage(
    page: Page,
    options: { key: string; viewport: string; root: string; group: string; out: string },
  ): Promise<{ rowsChecked: number; flags: readonly object[] }>;
};

let loaded: Promise<AlignAudit> | null = null;
function load(dir: string): Promise<AlignAudit> {
  loaded ??= import(pathToFileURL(resolve(dir, "scripts/align-audit.mjs")).href).then((mod: Partial<AlignAudit>) => {
    if (typeof mod.auditPage !== "function" || typeof mod.routePinnedFonts !== "function" || !mod.AUDIT_ROOT) {
      throw new Error(`${dir}: scripts/align-audit.mjs has no auditPage(); SLOCK_ALIGN_AUDIT needs a raft-design checkout that has it`);
    }
    return mod as AlignAudit;
  });
  return loaded;
}

/**
 * Before the page loads, after the spec's own routes (Playwright runs the last one registered first): the latin
 * Space Grotesk and Space Mono come from raft-design. Its answer to a Google Fonts request also replaces the spec's
 * 502, so in an audit run the spec's check for a stray Google Fonts request sees nothing.
 */
export async function routeAlignAuditFonts(page: Page, onFont: (pathname: string) => void) {
  if (!checkout) return;
  await (await load(checkout)).routePinnedFonts(page, { onFont: (url) => onFont(url.pathname) });
}

/** After the capture: measures the rows under `root`, the element (or the whole page) the capture took. */
export async function alignAuditCase(page: Page, caseId: string, { root, viewport }: {
  root: string;
  viewport: { width: number; height: number; density: number };
}) {
  if (!checkout) return;
  const audit = await load(checkout);
  const result = await audit.auditPage(page, {
    key: caseId,
    viewport: `${viewport.width}x${viewport.height}@${viewport.density}`,
    root,
    group: caseId.split(".").slice(0, 2).join("."),
    out: join(audit.AUDIT_ROOT, "slock"),
  });
  console.log(`align audit ${caseId}: ${result.rowsChecked} rows, ${result.flags.length} flagged`);
}
