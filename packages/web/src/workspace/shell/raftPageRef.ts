import { classifyLinkTarget, parseArtifactId, parseArtifactRef } from "@botiverse/raft-shared";

import { raftPermalinkHostnames } from "../../store/raftAppHosts";
import { shareableWebOrigin } from "../../utils/desktopShell";
import type { ArtifactObjectRef, PaneObjectRef } from "../openObject";

/**
 * Whether `url` names the Artifact itself, not one of its files: nothing after its id but `/v/<n>` (no file path, no
 * `/raw`), whatever comes before the id (`/artifacts/`, `/s/<server>/artifacts/`, the redirect host's bare `/<id>`).
 */
function namesArtifactItself(url: string): boolean {
  let segments: string[];
  try {
    segments = new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return false; // a bare id with no address around it: not a page at Raft's address
  }
  const at = segments.findIndex((segment) => parseArtifactId(segment) !== null);
  if (at < 0) return false;
  const rest = segments.slice(at + 1);
  return rest.length === 0 || (rest.length === 2 && rest[0] === "v" && /^\d+$/.test(rest[1]!));
}

/** Raft's own hostnames here: the page's and the server's list, and in Raft Desktop the web origin it was built for. */
function raftHostnames(): string[] {
  const hostnames = raftPermalinkHostnames();
  try {
    const web = new URL(shareableWebOrigin()).hostname;
    if (web && !hostnames.includes(web)) hostnames.push(web);
  } catch {
    // No usable origin (tests, odd embeds): the hostnames above only.
  }
  return hostnames;
}

/**
 * A page whose address is Raft's own (#proj-workspace:#493, A1): Raft's pages refuse to be framed, so the shell
 * never opens one as a web tab. What it is instead, read from the address once, here, for every open and drag the
 * shell takes (routeOpen, messageObjectSource), so no call site decides it:
 * - an Artifact's address (parseArtifactRef on Raft's app hosts and the Artifact hosts) naming the Artifact
 *   itself: that Artifact, as an Artifact tab (a deleted one shows the tab's own not-found state);
 * - any other address on Raft's app hosts (this page's, the server's; an Artifact's file or raw page there too):
 *   `"raft"`, left to its legacy opener (a new browser page, as with the flag off);
 * - anything else (another site, an App, an Artifact's file on the content domain, not a page): null, the page's own
 *   rules.
 */
export function raftOwnPageOf(ref: PaneObjectRef): ArtifactObjectRef | "raft" | null {
  if (ref.kind !== "page" || !ref.url || ref.app) return null;
  const raft = classifyLinkTarget(ref.url, raftHostnames()) === "raft";
  // The shared parser knows the Artifact hosts; an app host is one this address is already Raft's on.
  const artifact = parseArtifactRef(ref.url, { appHosts: raft ? [new URL(ref.url).hostname] : [] });
  if (artifact.kind === "id" && namesArtifactItself(ref.url)) {
    return { kind: "artifact", artifactId: artifact.id, ...(artifact.version !== undefined ? { version: artifact.version } : {}) };
  }
  return raft ? "raft" : null;
}
