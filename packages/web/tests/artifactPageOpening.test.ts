import assert from "node:assert/strict";
import { __embedTestInternals, __setEmbedModeForTests, hostToolbarDrawn, markHostToolbarDrawn } from "../src/embed";
import { artifactHashForPanel, artifactHostMenuShown, artifactHostOpenHash, artifactHostOpenPersonHash, artifactPageOpening, artifactPanelFromHash, isArtifactHostActionHash } from "../src/apps/artifacts/artifactPageOpening";
import { buildMessagePath } from "../src/utils/messagePath";

test("the Artifact page's address: ?panel= opens a list, ?comment= lands on a comment (#proj-workspace:#127)", () => {
  assert.deepEqual(artifactPageOpening(""), { panel: null, comment: null });
  assert.deepEqual(artifactPageOpening("?panel=comments"), { panel: "comments", comment: null });
  assert.deepEqual(artifactPageOpening("?panel=versions&shown=3"), { panel: "versions", comment: null });
  // The Files panel (#proj-workspace:#239).
  assert.deepEqual(artifactPageOpening("?panel=files"), { panel: "files", comment: null });
  assert.deepEqual(
    artifactPageOpening("?embed=raft-settings-v1&shell=host&comment=c_0a15bfae-7fb0-41a5-8990-693be88d87ef"),
    { panel: null, comment: "c_0a15bfae-7fb0-41a5-8990-693be88d87ef" },
  );
  // A comment copied from raft-artifacts.com.
  assert.equal(artifactPageOpening("?comment=lc_42").comment, "lc_42");
  // Anything else is ignored, never an error.
  assert.deepEqual(artifactPageOpening("?panel=folders&comment=<script>"), { panel: null, comment: null });
  assert.equal(artifactPageOpening(`?comment=c_${"a".repeat(200)}`).comment, null);
});

test("#panel= is the list open now, written by the App and by the page; other hashes are left alone", () => {
  assert.equal(artifactPanelFromHash("#panel=comments"), "comments");
  assert.equal(artifactPanelFromHash("#panel=versions"), "versions");
  assert.equal(artifactPanelFromHash("#panel=files"), "files");
  assert.equal(artifactPanelFromHash("#panel=none"), "none");
  for (const other of ["", "#", "#panel=folders", "#comment-1", "#panel=comments&x=1", "#host=close"]) assert.equal(artifactPanelFromHash(other), null, other);
  assert.equal(artifactHashForPanel("comments"), "#panel=comments");
  assert.equal(artifactHashForPanel("versions"), "#panel=versions");
  assert.equal(artifactHashForPanel("files"), "#panel=files");
  assert.equal(artifactHashForPanel("none"), "", "none open is no hash");
});

test("#host=open&to=: only a message's address, encoded whole; recognised as a host request (#proj-workspace:#351)", () => {
  assert.equal(artifactHostOpenHash("/s/acme/channel/c1?msg=m1"), "#host=open&to=%2Fs%2Facme%2Fchannel%2Fc1%3Fmsg%3Dm1");
  assert.equal(artifactHostOpenHash("/s/acme/dm/d1?msg=m1"), "#host=open&to=%2Fs%2Facme%2Fdm%2Fd1%3Fmsg%3Dm1");
  // A reply: the thread the link adds (buildMessagePath's `thread=<channel>:<root>`) goes along.
  const reply = "/s/acme/channel/c1?msg=m2&thread=c1%3Am1";
  const replyHash = artifactHostOpenHash(reply);
  assert.equal(replyHash, `#host=open&to=${encodeURIComponent(reply)}`);
  assert.equal(decodeURIComponent(replyHash!.slice("#host=open&to=".length)), reply, "the App decodes the address back");
  // A task conversation message (#409): `task=<channel>:task:<taskId>` rides alongside `msg=`.
  const taskMsg = buildMessagePath("/s/acme", "c1", "m3", { taskId: "t375" });
  assert.equal(taskMsg, "/s/acme/channel/c1?msg=m3&task=c1%3Atask%3At375");
  const taskHash = artifactHostOpenHash(taskMsg);
  assert.equal(taskHash, `#host=open&to=${encodeURIComponent(taskMsg)}`);
  assert.equal(isArtifactHostActionHash(taskHash!), true);
  // Anything else is never sent.
  for (const other of ["", "/s/acme/channel/c1", "/s/acme/channel/c1?thread=c1%3Am1", "/s/acme/channel/c1?msg=", "/s/acme/members?msg=m1",
    "/artifacts/a1?msg=m1", "https://evil.example/s/acme/channel/c1?msg=m1", "//evil.example/s/a/channel/c?msg=m", "/s/acme/channel/c1?msg=m1#x"]) {
    assert.equal(artifactHostOpenHash(other), null, other);
  }
  for (const hash of ["#host=close", "#host=copy-link", "#host=row-expand", "#host=open&to=%2Fs%2Facme%2Fchannel%2Fc1%3Fmsg%3Dm1", artifactHostOpenHash(reply)!]) {
    assert.equal(isArtifactHostActionHash(hash), true, hash);
    assert.equal(artifactPanelFromHash(hash), null, `not a panel: ${hash}`);
  }
  for (const hash of ["", "#host=", "#host=open&to=", "#host=open&to=/s/a", "#host=close&to=x", "#panel=comments", "#host=open&to=a&b=c"]) {
    assert.equal(isArtifactHostActionHash(hash), false, hash);
  }
});

test("#host=open&to= for person: only /s/<slug>/(agent|human)/<id>, encoded whole (#proj-workspace:#524)", () => {
  const agentHash = artifactHostOpenPersonHash("/s/acme/agent/agent-1");
  const humanHash = artifactHostOpenPersonHash("/s/acme/human/user-1");
  assert.equal(agentHash, "#host=open&to=%2Fs%2Facme%2Fagent%2Fagent-1");
  assert.equal(humanHash, "#host=open&to=%2Fs%2Facme%2Fhuman%2Fuser-1");
  assert.equal(decodeURIComponent(agentHash!.slice("#host=open&to=".length)), "/s/acme/agent/agent-1");
  assert.equal(isArtifactHostActionHash(agentHash!), true);
  assert.equal(isArtifactHostActionHash(humanHash!), true);
  assert.equal(artifactPanelFromHash(agentHash!), null);
  // Message paths, extra segments, queries, fragments, dot segments, and origins are rejected.
  for (const other of [
    "",
    "/s/acme/channel/c1?msg=m1",
    "/s/acme/agent/agent-1?agentTab=activity",
    "/s/acme/agent/agent-1#x",
    "/s/acme/agent/agent-1/activity",
    "/s/acme/agent/",
    "/s//agent/agent-1",
    "/s/../agent/agent-1",
    "/s/acme/agent/..",
    "/s/acme/member/user-1",
    "https://evil.example/s/acme/agent/agent-1",
    "//evil.example/s/acme/human/user-1",
  ]) {
    assert.equal(artifactHostOpenPersonHash(other), null, other);
  }
  // Message hash helper still rejects person paths.
  assert.equal(artifactHostOpenHash("/s/acme/agent/agent-1"), null);
});

test("artifactHostMenuShown: shows only desktop-mode while keeping open-in-browser parsed for hostToolbar=1 compat (#399)", () => {
  try {
    const withDesktopAndBrowser = __embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=desktop-mode,open-in-browser");
    const restoreBoth = __setEmbedModeForTests(withDesktopAndBrowser);
    assert.equal(artifactHostMenuShown(), true);
    restoreBoth();

    const withFloatWindowOnly = __embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=float-window");
    assert.deepEqual(withFloatWindowOnly.hostMenu, ["float-window"]);
    const restoreFloat = __setEmbedModeForTests(withFloatWindowOnly);
    assert.equal(artifactHostMenuShown(), true);
    restoreFloat();

    // `row-expand` is a trailing window control outside ⋯ (#proj-mobile:#636), so alone it renders no ⋯ host group.
    const withRowExpandOnly = __embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=copy-link,share-link,row-expand");
    assert.deepEqual(withRowExpandOnly.hostMenu, ["copy-link", "share-link", "row-expand"]);
    const restoreRowExpand = __setEmbedModeForTests(withRowExpandOnly);
    assert.equal(artifactHostMenuShown(), false);
    restoreRowExpand();

    // Older <1.29 mobile client sending only open-in-browser,copy-link: no host menu items render,
    // while hostMenu still keeps open-in-browser non-empty so markHostToolbarDrawn() sets hostToolbar=1.
    const legacyBrowserOnly = __embedTestInternals.parseEmbedMode("?embed=raft-settings-v1&shell=host&hostMenu=open-in-browser,copy-link");
    assert.deepEqual(legacyBrowserOnly.hostMenu, ["open-in-browser", "copy-link"]);
    const restoreLegacy = __setEmbedModeForTests(legacyBrowserOnly);
    assert.equal(artifactHostMenuShown(), false);
    assert.equal(hostToolbarDrawn(), false);
    markHostToolbarDrawn();
    assert.equal(hostToolbarDrawn(), true);
    restoreLegacy();
  } finally {
    __embedTestInternals.reset();
  }
});
