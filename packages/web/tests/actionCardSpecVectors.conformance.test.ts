/**
 * The web against the shared action-card.v1 vectors (packages/shared/src/
 * actionCard.v1.vector.json, schemaVersion 14, the file the Kotlin App pins).
 * The shared test checks parse and strip; this checks what the web draws from
 * a vector card: readActionCardSpec with the web's own capabilities
 * (WEB_ACTION_CARD_SPEC_CAPABILITIES), which since schemaVersion 11 are every
 * capability of the contract (close.v1, intent.invite_external,
 * intent.migrate_agent_batch_progress and, since schemaVersion 12,
 * intent.mcp_account_connect and, since schemaVersion 13,
 * intent.create_external_agent and, since schemaVersion 14,
 * intent.cancel_external_agent_login included). On the web a button this build
 * cannot run is Reload, one per card (withOneReload), so a strip output is
 * compared through that.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ActionCardRenderedCard } from "@botiverse/raft-shared";
import { readActionCardSpec, WEB_ACTION_CARD_SPEC_CAPABILITIES } from "../src/components/actions/actionCardSpecRead";
import { withOneReload } from "../src/components/actions/actionCardTreeParts";

type CardVector = { name: string; card: unknown; read: "accept" | "reject"; strip?: Record<string, unknown> };
const vectorBytes = readFileSync(resolve(import.meta.dirname, "../../shared/src/actionCard.v1.vector.json"));
const vectors = JSON.parse(vectorBytes.toString("utf8")) as { schemaVersion: number; cards: CardVector[]; capabilitySets: Record<string, string[]> };
const cards = vectors.cards;
const sets = vectors.capabilitySets;

/** What the web draws from a strip output (null: the legacy presentation). */
const drawn = (stripped: unknown) => (stripped ? withOneReload(stripped as ActionCardRenderedCard) : null);

test("the vectors are schemaVersion 14 at the recorded SHA-256, and the web declares every capability of it", () => {
  assert.equal(createHash("sha256").update(vectorBytes).digest("hex"), "bab68b6a54c8216d0f9fd27c0fffcecaf7dae990b603e9cba8fd1c2242c82031");
  assert.equal(vectors.schemaVersion, 14);
  assert.deepEqual([...WEB_ACTION_CARD_SPEC_CAPABILITIES].sort(), [...sets.all!].sort());
});

test("every vector card: the web reads what the contract reads with all capabilities, and refuses what it refuses", () => {
  for (const vector of cards) {
    if (vector.read === "reject") {
      assert.equal(readActionCardSpec(vector.card), null, vector.name);
      continue;
    }
    if (vector.strip && "all" in vector.strip) assert.deepEqual(readActionCardSpec(vector.card), drawn(vector.strip.all), vector.name);
  }
});

test("schemaVersion 11 cases: close, open invite_external and migrate_agent_batch_progress kept; close in a result, destructive or in the body's wrong place refused", () => {
  const byName = new Map(cards.map((vector) => [vector.name, vector]));
  const v11 = ["close_button", "close_in_result", "close_unknown_key", "close_destructive", "open_invite_external",
    "result_open_migrate_agent_batch_progress", "spec_open_migrate_agent_batch_progress"];
  for (const name of v11) assert.ok(byName.has(name), `${name} is in the vectors`);
  const buttonAction = (card: ActionCardRenderedCard | null, tree: "spec" | "result", id: string) => {
    const node = card?.[tree]?.elements[id];
    return node?.type === "Button" ? node.props.action : null;
  };
  assert.deepEqual(buttonAction(readActionCardSpec(byName.get("close_button")!.card), "spec", "decline"), { kind: "close" });
  assert.deepEqual(buttonAction(readActionCardSpec(byName.get("open_invite_external")!.card), "spec", "invite"), { kind: "open", intent: "invite_external" });
  assert.deepEqual(buttonAction(readActionCardSpec(byName.get("result_open_migrate_agent_batch_progress")!.card), "result", "progress"),
    { kind: "open", intent: "migrate_agent_batch_progress" });
  for (const name of ["close_in_result", "close_destructive", "spec_open_migrate_agent_batch_progress"]) {
    assert.equal(readActionCardSpec(byName.get(name)!.card), null, name);
  }
  // A close with a key it does not take: the web cannot trust the press, so Reload (on the web) in its place.
  assert.equal(buttonAction(readActionCardSpec(byName.get("close_unknown_key")!.card), "spec", "decline")?.kind, "open_web");
});

test("schemaVersion 12 cases: open mcp_account_connect kept as the button it is (no Reload), and refused in a result", () => {
  const byName = new Map(cards.map((vector) => [vector.name, vector]));
  const read = readActionCardSpec(byName.get("open_mcp_account_connect")!.card);
  const node = read?.spec.elements.connectMyAccount;
  assert.deepEqual(node?.type === "Button" ? node.props.action : null, { kind: "open", intent: "mcp_account_connect" });
  assert.equal(readActionCardSpec(byName.get("result_open_mcp_account_connect")!.card), null);
});

test("schemaVersion 13 cases: open create_external_agent kept as the button it is (the external agent dialog, never the hosted one), and refused in a result", () => {
  const byName = new Map(cards.map((vector) => [vector.name, vector]));
  const read = readActionCardSpec(byName.get("open_create_external_agent")!.card);
  const node = read?.spec.elements.createExternalAgent;
  assert.deepEqual(node?.type === "Button" ? node.props.action : null, { kind: "open", intent: "create_external_agent" });
  assert.equal(readActionCardSpec(byName.get("result_open_create_external_agent")!.card), null);
});

test("schemaVersion 14 cases: open cancel_external_agent_login kept as the button it is in a done card's result", () => {
  const byName = new Map(cards.map((vector) => [vector.name, vector]));
  const read = readActionCardSpec(byName.get("result_open_cancel_external_agent_login")!.card);
  const button = Object.values(read?.result?.elements ?? {}).find((node) => node.type === "Button");
  assert.deepEqual(button?.type === "Button" ? button.props.action : null, { kind: "open", intent: "cancel_external_agent_login" });
});

test("every capability set a vector strips for (no_close among them): the web's read with that set draws the vector's strip", () => {
  let noClose = 0;
  for (const vector of cards) {
    if (vector.read !== "accept") continue;
    for (const [set, expected] of Object.entries(vector.strip ?? {})) {
      assert.deepEqual(readActionCardSpec(vector.card, sets[set]), drawn(expected), `${vector.name}: ${set}`);
      if (set === "no_close") noClose += 1;
    }
  }
  assert.ok(noClose > 0, "no_close is exercised");
});
