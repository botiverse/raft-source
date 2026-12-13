/**
 * A message's Artifact card, while its reference resolves, shows the picture's empty box between its title row and its
 * meta line: the same box the loaded card keeps until its screenshot is read, so the card doesn't move by the box's
 * height when it loads. Layout is not measured here (the visual case components.artifacts.message-card.loading.* shows
 * both heights); this guards the structure and that the box is the card's own. Needs a DOM: `pnpm run test:dom`.
 */
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { ArtifactMessageCardLoading } from "../src/apps/artifacts/ArtifactMessageCard";
import { ARTIFACT_CARD_COVER_BOX_CLASS } from "../src/apps/artifacts/artifactCardClasses";
import { TestIntlProvider } from "./helpers/intl";

afterEach(cleanup);

it("keeps the picture's box between the title row and the meta line, as the card's pending cover does", () => {
  render(<TestIntlProvider><ArtifactMessageCardLoading /></TestIntlProvider>);
  const title = screen.getByTestId("artifact-card-loading-title");
  const box = screen.getByTestId("artifact-card-loading-cover");
  const meta = screen.getByTestId("artifact-card-loading-meta");
  expect(box.className).toContain(ARTIFACT_CARD_COVER_BOX_CLASS);
  expect(box.parentElement?.className).toContain("mt-2");
  expect(box.parentElement?.className).not.toContain("border-y");
  expect(box.parentElement?.className).not.toContain("border-t");
  expect(box.parentElement?.className).not.toContain("border-b");
  expect(box.parentElement?.className).not.toContain("border-line-hairline");
  // The picture is the page's first screen cut across its height: its foot fades (DS Spacing, Edges fade), its top doesn't.
  const frameClasses = (box.parentElement?.className ?? "").split(/\s+/);
  expect(frameClasses).toContain("mask-fade-b-edge");
  expect(frameClasses.some((c) => c.startsWith("mask-fade-t"))).toBe(false);
  // The mask paints the picture over the title link's card-wide hit area; the picture lets the click through.
  expect(frameClasses).toContain("pointer-events-none");
  expect(title.compareDocumentPosition(box.parentElement as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect((box.parentElement as Node).compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
