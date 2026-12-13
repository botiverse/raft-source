// `raft-computer diagnostics export` — CLI presenter over `api.exportDiagnostics`.
//
// Works with the login dropped and the service down: the server slug is
// matched against the LOCAL attachments only (no preflight refresh, unlike
// `resolveTargetServerId`), and no network call is made. Without a slug every
// server directory on this Computer is included — the owner is exporting
// their own machine. The last line printed is the bundle's full path, so a
// script (or a person) can pick it up.
import { resolveRaftHome } from "./paths";
import { formatServerSlugDisplay, listServerAttachments, normalizeServerSlug } from "./serverState";
import { info, present } from "./output";
import { ComputerError } from "./lib/errors";
import { createComputerApi } from "./lib/api";
import { resolveDiagnosticsWindow } from "./diagnosticsExport";
import type { ComputerCliDiagnosticsExportJson } from "@botiverse/raft-shared";
import { COMPUTER_VERSION } from "./version";

async function localServerIdForSlug(slockHome: string, slug: string): Promise<string> {
  const wanted = normalizeServerSlug(slug);
  const attachments = await listServerAttachments(slockHome);
  const match = attachments.find((a) => a.serverSlug && normalizeServerSlug(a.serverSlug) === wanted);
  if (match) return match.serverId;
  const known = attachments.map((a) => formatServerSlugDisplay(a.serverSlug)).join(", ");
  throw new ComputerError(
    "NOT_ATTACHED",
    `${formatServerSlugDisplay(wanted)} is not attached on this Computer${known ? ` (attached: ${known})` : ""}. Omit the server to export all of them.`,
  );
}

export async function runDiagnosticsExport(opts: {
  server?: string | null;
  since?: string;
  from?: string;
  to?: string;
  out?: string;
  desktopLogs?: string[];
  json?: boolean;
}): Promise<void> {
  const slockHome = resolveRaftHome();
  await present(async () => {
    const window = resolveDiagnosticsWindow({ since: opts.since, from: opts.from, to: opts.to });
    const serverId = opts.server ? await localServerIdForSlug(slockHome, opts.server) : undefined;
    const result = await createComputerApi(slockHome).exportDiagnostics({
      window,
      ...(serverId ? { serverId } : {}),
      ...(opts.out ? { outPath: opts.out } : {}),
      ...(opts.desktopLogs?.length ? { desktopLogDirs: opts.desktopLogs } : {}),
    });
    const { manifest } = result;
    if (opts.json) {
      const skipped: Record<string, number> = {};
      for (const s of manifest.skipped) skipped[s.reason] = (skipped[s.reason] ?? 0) + 1;
      const json: ComputerCliDiagnosticsExportJson = {
        path: result.path,
        zipBytes: result.zipBytes,
        window: manifest.window,
        files: manifest.files.length,
        skipped,
        pruned: result.pruned.length,
        cliVersion: COMPUTER_VERSION,
      };
      process.stdout.write(`${JSON.stringify(json)}\n`);
      return;
    }
    info(`Window: ${manifest.window.from} to ${manifest.window.to} (UTC)`);
    info(`Included ${manifest.files.length} file(s) plus status and manifest; ${manifest.skipped.length} left out (reasons in manifest.json).`);
    info("Secrets are masked on a best-effort basis. The bundle holds log lines from every agent on this Computer, including runtime error output; check it before you share it.");
    if (result.pruned.length > 0) info(`Removed ${result.pruned.length} older bundle(s); the newest 5 are kept.`);
    info("To send it to the Raft team, attach this file in Raft under Settings → Feedback → New feedback:");
    info(result.path);
  });
}
