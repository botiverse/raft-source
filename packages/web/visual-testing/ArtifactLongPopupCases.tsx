import { useEffect, useState } from "react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactActor, ArtifactPresence as Presence, ArtifactShownActor, ArtifactVersionSummary, ArtifactViewerData } from "@botiverse/raft-shared";

import { ArtifactPresence } from "../src/apps/artifacts/ArtifactPresence";
import { ArtifactVersionTag } from "../src/apps/artifacts/ArtifactVersionHistory";
import { setArtifactSourceForTests } from "../src/apps/artifacts/artifactSource";
import { fakeArtifactSource } from "../src/apps/artifacts/fakeArtifactSource";

// raft-ui 0.106: DropdownMenuContent and PopoverBody scroll inside the popup's available height
// (faded edges), in place of slock's own scroller. Two long popups in a short window, opened by the
// case's click (sharedCases.json): the header's version tag menu over 25 versions
// (ArtifactVersionTag, `artifact-version-list`), and the readers popover over 30 people and agents
// (ArtifactPresence, `artifact-presence-list`), whose body scrolls inside the popover. The real
// components on the fake data source's launch plan, with the versions and readers made longer here.
// raft-ui 0.106.2: the readers popover stays under the count and shrinks to the room there; `.900`
// is the 900px window where 0.106.0-0.106.1 opened it beside the count at full height.

export const ARTIFACT_LONG_POPUP_CASE_IDS = [
  "components.artifacts.version-menu.long",
  "components.artifacts.readers-popover.long",
  "components.artifacts.readers-popover.long.900",
] as const;
type CaseId = (typeof ARTIFACT_LONG_POPUP_CASE_IDS)[number];

const MINUTE = 60_000;
const VERSIONS = 25;
const READERS = 30;
const NAMES = ["ada", "bao", "cora", "dev", "eli", "fern", "gus", "hana", "ivo", "juno", "kai", "lena", "milo", "nia", "otto", "pia", "quin", "rosa", "sami", "tao", "uma", "vik", "wren", "xia", "yuri", "zoe", "arlo", "bea", "cyd", "dax"];

function noop() {}

/** Minutes before the case's fixed clock (the spec pins it), as an ISO time. */
function ago(minutes: number, now: number): string {
  return new Date(now - minutes * MINUTE).toISOString();
}

function longVersions(publisher: ArtifactShownActor, now: number): ArtifactVersionSummary[] {
  return Array.from({ length: VERSIONS }, (_, i) => VERSIONS - i).map((number) => ({
    number,
    publisher,
    createdAt: ago(10 + (VERSIONS - number) * 95, now),
    // Every third version without a note: its line names the file it changed.
    note: number % 3 === 0 ? null : `Revise the launch checklist, pass ${number}`,
    changedPaths: ["plan.md"],
  }));
}

function person(i: number): ArtifactActor {
  const name = NAMES[i % NAMES.length]!;
  // Every fourth an agent, so the list has both faces.
  return i % 4 === 3
    ? { type: "agent", id: `visual-agent-${name}`, name, displayName: name[0]!.toUpperCase() + name.slice(1), avatarUrl: "pixel:fox" }
    : { type: "user", id: `visual-user-${name}`, name, displayName: name, avatarUrl: null };
}

function longPresence(now: number): Presence {
  const viewing: Presence["viewing"] = [0, 1, 2, 3].map((i) => {
    const actor = person(i);
    return actor.type === "agent"
      ? { actor: { ...actor, type: "agent" as const }, state: "reading" as const, path: null, since: ago(i + 1, now) }
      : { actor: { ...actor, type: "user" as const }, state: "viewing" as const, path: "plan.md", since: ago(i + 1, now) };
  });
  const rest = Array.from({ length: READERS - viewing.length }, (_, k) => k + viewing.length);
  return {
    viewing,
    readCurrentVersion: rest.filter((i) => i % 5 !== 0).map((i) => ({ actor: person(i), at: ago(i * 37, now) })),
    readOtherVersion: rest.filter((i) => i % 5 === 0).map((i) => ({ actor: person(i), at: ago(i * 37, now), version: 1 })),
  };
}

function useLaunchPlan(): { data: ArtifactViewerData; presence: Presence } | null {
  const [loaded, setLoaded] = useState<{ data: ArtifactViewerData; presence: Presence } | null>(null);
  useEffect(() => {
    setArtifactSourceForTests(fakeArtifactSource);
    let live = true;
    void fakeArtifactSource.viewer({ id: asArtifactId("pt_fake-launch-plan"), version: null }).then((result) => {
      if (!live || result.status !== "ok") return;
      const { card } = result.data;
      const now = Date.now();
      setLoaded({
        data: {
          ...result.data,
          card: { ...card, version: VERSIONS, latestVersion: VERSIONS },
          versions: longVersions(card.author, now),
        },
        presence: longPresence(now),
      });
    });
    return () => {
      live = false;
    };
  }, []);
  return loaded;
}

/** A head as the Artifact's: its title, the version tag and the readers. */
function Head({ data, presence }: { data: ArtifactViewerData; presence: Presence }) {
  return (
    <div className="flex items-center gap-2 border-b border-line-seam px-4 py-3">
      <h1 className="truncate text-headline font-bold">{data.card.title}</h1>
      <ArtifactVersionTag data={data} phone={false} onPick={noop} onOpenSheet={noop} />
      <ArtifactPresence presence={presence} />
    </div>
  );
}

export function ArtifactLongPopupCase({ caseId }: { caseId: CaseId }) {
  const loaded = useLaunchPlan();
  return (
    <main className="h-dvh bg-layer-canvas font-display text-foreground" data-visual-case={caseId}>
      {loaded ? <Head data={loaded.data} presence={loaded.presence} /> : null}
      <p className="px-4 pt-6 text-body text-ink-2">Goal: ship 1.1 before September 30.</p>
    </main>
  );
}
