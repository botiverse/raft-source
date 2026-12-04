// Phone Share sheet's "Send file to other apps" (artifactShareFile.ts, #proj-workspace:#435):
// single-file non-HTML Artifacts (PDF, image, CSV, text, Markdown) qualify; HTML pages and
// multi-file Artifacts stay link-only; browser capability check and AbortError handling.
import assert from "node:assert/strict";
import { test } from "vitest";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactKind, ArtifactViewerData } from "@botiverse/raft-shared";

import {
  ARTIFACT_SHARE_MAX_BYTES,
  artifactShareFile,
  artifactShareTarget,
  offersArtifactShare,
  shareArtifactFile,
} from "../src/apps/artifacts/artifactShareFile";
import { canShareFiles, isShareAbort } from "../src/apps/artifacts/webShareFiles";
import type { FileShareNavigator } from "../src/apps/artifacts/webShareFiles";

const ID = asArtifactId("pt_3c10b4ed-d947-49df-9031-91ae837f010a");

function shown(
  title: string,
  cardKind: ArtifactKind,
  files: Array<{ path: string; kind?: ArtifactKind; entry?: boolean; sizeBytes?: number }>,
): Pick<ArtifactViewerData, "card" | "files"> {
  return {
    card: { id: ID, version: 3, title, kind: cardKind },
    files: files.map((file) => ({
      path: file.path,
      entry: file.entry ?? false,
      sizeBytes: file.sizeBytes ?? 1024,
      kind: file.kind ?? cardKind,
    })),
  } as unknown as Pick<ArtifactViewerData, "card" | "files">;
}

function sharing(answer: boolean | ((data: ShareData) => boolean)): FileShareNavigator & { asked: File[][]; shared: ShareData[] } {
  const asked: File[][] = [];
  const shared: ShareData[] = [];
  return {
    asked,
    shared,
    canShare(data: ShareData) {
      asked.push(data.files ?? []);
      return typeof answer === "function" ? answer(data) : answer;
    },
    async share(data: ShareData) {
      shared.push(data);
    },
  };
}

test("single-file non-HTML Artifacts (PDF, image, CSV, text, Markdown) produce a target named by Download's rule", () => {
  assert.deepEqual(artifactShareTarget(shown("Q3 Contract", "pdf", [{ path: "contract.pdf", entry: true }])), {
    path: "contract.pdf",
    name: "Q3 Contract.pdf",
    type: "application/pdf",
  });
  assert.deepEqual(artifactShareTarget(shown("Wireframe", "image", [{ path: "wireframe.png", entry: true }])), {
    path: "wireframe.png",
    name: "Wireframe.png",
    type: "image/png",
  });
  assert.deepEqual(artifactShareTarget(shown("Signups", "csv", [{ path: "signups.csv", entry: true }])), {
    path: "signups.csv",
    name: "Signups.csv",
    type: "text/csv",
  });
  assert.deepEqual(artifactShareTarget(shown("Runbook", "text", [{ path: "runbook.txt", entry: true }])), {
    path: "runbook.txt",
    name: "Runbook.txt",
    type: "text/plain",
  });
  assert.deepEqual(artifactShareTarget(shown("Launch plan", "markdown", [{ path: "plan.md", entry: true }])), {
    path: "plan.md",
    name: "Launch plan.md",
    type: "text/markdown",
  });
});

test("HTML pages (single-file or multi-file) and multi-file non-HTML Artifacts return null", () => {
  assert.equal(artifactShareTarget(shown("Weekly plan", "html", [{ path: "index.html", kind: "html", entry: true }])), null);
  assert.equal(artifactShareTarget(shown("Sneaky html", "other", [{ path: "page.htm", kind: "other", entry: true }])), null);
  assert.equal(artifactShareTarget(shown("Card html", "html", [{ path: "data.txt", kind: "text", entry: true }])), null);
  assert.equal(
    artifactShareTarget(shown("Site", "html", [{ path: "index.html", kind: "html", entry: true }, { path: "style.css", kind: "text" }])),
    null,
  );
  assert.equal(
    artifactShareTarget(shown("Docs", "markdown", [{ path: "a.md", kind: "markdown", entry: true }, { path: "b.md", kind: "markdown" }])),
    null,
  );
});

test("no file, or one above the 50 MiB cap, returns null", () => {
  assert.equal(artifactShareTarget(shown("Empty", "other", [])), null);
  assert.equal(artifactShareTarget(shown("Big", "pdf", [{ path: "big.pdf", entry: true, sizeBytes: ARTIFACT_SHARE_MAX_BYTES + 1 }])), null);
  assert.notEqual(artifactShareTarget(shown("Fits", "pdf", [{ path: "fits.pdf", entry: true, sizeBytes: ARTIFACT_SHARE_MAX_BYTES }])), null);
});

test("offersArtifactShare requires share + canShare and canShare returning true for the file", () => {
  const target = { path: "report.pdf", name: "Plan.pdf", type: "application/pdf" };
  assert.equal(offersArtifactShare(target, undefined), false);
  assert.equal(offersArtifactShare(target, {}), false);
  assert.equal(offersArtifactShare(target, { canShare: () => true }), false, "no share");
  assert.equal(offersArtifactShare(target, { share: async () => {} }), false, "no canShare");
  assert.equal(offersArtifactShare(target, sharing(false)), false, "canShare says no");
  assert.equal(
    offersArtifactShare(
      target,
      sharing(() => {
        throw new TypeError("not allowed");
      }),
    ),
    false,
    "canShare throws",
  );

  const nav = sharing(true);
  assert.equal(offersArtifactShare(target, nav), true);
  assert.equal(nav.asked.length, 1);
  assert.equal(nav.asked[0]!.length, 1);
  assert.equal(nav.asked[0]![0]!.name, "Plan.pdf");
  assert.equal(nav.asked[0]![0]!.type, "application/pdf");
  assert.equal(nav.shared.length, 0, "asking shares nothing");
});

test("artifactShareFile builds a File with the target's name, type and bytes", async () => {
  const file = artifactShareFile({ path: "report.pdf", name: "周计划.pdf", type: "application/pdf" }, new Blob(["%PDF-1.7"]));
  assert.equal(file.name, "周计划.pdf");
  assert.equal(file.type, "application/pdf");
  assert.equal(await file.text(), "%PDF-1.7");
});

test("shareArtifactFile calls navigator.share synchronously before any await, with files alone", async () => {
  const file = new File(["bytes"], "Plan.pdf", { type: "application/pdf" });
  const nav = sharing(true);
  const result = shareArtifactFile(file, nav);
  assert.equal(nav.shared.length, 1);
  assert.deepEqual(Object.keys(nav.shared[0]!), ["files"]);
  assert.equal(nav.shared[0]!.files![0], file);
  assert.equal(await result, "shared");
});

test("a cancelled share sheet (AbortError) resolves quietly; any other failure rejects", async () => {
  const file = new File(["bytes"], "Plan.pdf", { type: "application/pdf" });
  const rejecting = (error: unknown): FileShareNavigator => ({ canShare: () => true, share: () => Promise.reject(error) });
  assert.equal(await shareArtifactFile(file, rejecting(new DOMException("Share canceled", "AbortError"))), "cancelled");
  assert.equal(await shareArtifactFile(file, rejecting(Object.assign(new Error("cancelled"), { name: "AbortError" }))), "cancelled");
  await assert.rejects(shareArtifactFile(file, rejecting(new DOMException("No activation", "NotAllowedError"))), { name: "NotAllowedError" });
  const throwing: FileShareNavigator = {
    canShare: () => true,
    share: () => {
      throw new DOMException("Share canceled", "AbortError");
    },
  };
  assert.equal(await shareArtifactFile(file, throwing), "cancelled");
  await assert.rejects(shareArtifactFile(file, {}), TypeError);
});

test("canShareFiles and isShareAbort handle edge inputs", () => {
  const files = [new File(["png"], "page.png", { type: "image/png" })];
  assert.equal(canShareFiles(files, undefined), false);
  assert.equal(canShareFiles(files, sharing(true)), true);
  assert.equal(canShareFiles(files, sharing(false)), false);
  assert.equal(isShareAbort(new DOMException("x", "AbortError")), true);
  assert.equal(isShareAbort(new DOMException("x", "NotAllowedError")), false);
  assert.equal(isShareAbort("AbortError"), false);
  assert.equal(isShareAbort(null), false);
});
