// A sign-in from Raft Desktop's built-in browser asks the App's lookup of the Server the decision prefers first (the
// one the request names, else the conversation's), and only where that answer alone cannot decide every other
// Server's: the decision (signInSkipTarget), the registered-address check and the sheet's App name are then always
// what every Server's lookups give.
import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../../api/client", () => ({ default: api }));

import { isRegisteredReturnAddress, lookUpSignInApp, lookUpSignInAppFirst, registeredReturnAddresses } from "../desktopBrowserSignInRequest";
import { firstSignInLookupServer, signInDecidedBy, signInSkipTarget } from "../desktopBrowserSignInSkip";
import type { SignInLookup } from "../desktopBrowserSignInSkip";
import { answeringLookupBatches } from "../../../../tests/helpers/clientLookupBatches";

const RETURN_URL = "https://orbital.example.com/return";
const BASE = `?flow=oidc&client_id=orbital-notes&return_to=${encodeURIComponent(RETURN_URL)}&scope=openid+profile`;
const ALPHA = { id: "server-a", slug: "alpha" };
const LAUNCH = { id: "server-1", slug: "launch" };
const GAMMA = { id: "server-c", slug: "gamma" };
const SERVERS = [ALPHA, LAUNCH, GAMMA];
const IDS = SERVERS.map((server) => server.id);

/** One Server's lookup: refused or failed, registered with another address, or ready / suspended with a consent or none. */
type State = "refused" | "error" | "elsewhere" | "covered" | "partial" | "none" | "suspended";
const STATES: State[] = ["refused", "error", "elsewhere", "covered", "partial", "none", "suspended"];

function answerOf(state: State, loginMode: "server" | "account"): Record<string, unknown> | Error {
  if (state === "refused") return Object.assign(new Error("403"), { response: { status: 403 } });
  if (state === "error") return Object.assign(new Error("500"), { response: { status: 500 } });
  return {
    clientId: "orbital-notes",
    name: "Orbital Notes",
    returnUrl: state === "elsewhere" ? "https://orbital.example.com/other" : RETURN_URL,
    availability: state === "suspended" ? "suspended" : "ready",
    ...(loginMode === "account" ? { loginMode } : {}),
    ...(state === "covered" || state === "suspended" ? { consent: { granted: true, coversRequested: true } } : {}),
    ...(state === "partial" ? { consent: { granted: true, coversRequested: false } } : {}),
  };
}

/** Each Server answers its state; `asked` records which were asked, in order. */
function serve(states: Record<string, State>, loginMode: "server" | "account" = "server") {
  const asked: string[] = [];
  api.get.mockImplementation(answeringLookupBatches(async (_url: string, config: { params: { server_id: string } }) => {
    const serverId = config.params.server_id;
    asked.push(serverId);
    const answer = answerOf(states[serverId] ?? "refused", loginMode);
    if (answer instanceof Error) throw answer;
    return { data: answer };
  }));
  return asked;
}

/** What the host decides from these lookups: refused, approved without the sheet (where), or the sheet (with the name it shows). */
function decision(search: string, lookups: readonly SignInLookup[], preferred: string | null) {
  const request = { setupSearch: search, returnUrl: RETURN_URL };
  if (!isRegisteredReturnAddress(RETURN_URL, registeredReturnAddresses(lookups))) return { refused: true };
  const skip = signInSkipTarget(request, lookups, SERVERS, preferred);
  return skip ? { skip } : { sheet: lookups.find((lookup) => typeof lookup.client.name === "string")?.client.name ?? null };
}

async function host(search: string, preferred: string | null) {
  const request = { clientId: "orbital-notes", scope: "openid profile", setupSearch: search, returnUrl: RETURN_URL };
  const first = firstSignInLookupServer(request, SERVERS, preferred);
  return lookUpSignInAppFirst(request, IDS, first, (lookup) => signInDecidedBy(request, lookup, SERVERS, preferred));
}

beforeEach(() => {
  api.get.mockReset();
});

test("for every Server's answer, request and conversation's Server: the same decision as asking every Server at once", async () => {
  const searches = [
    BASE,
    `${BASE}&prompt=consent`,
    `${BASE}&server=alpha`,
    `${BASE}&server=launch`,
    `${BASE}&server=server-c`,
    `${BASE}&server=nobody`,
  ];
  let alone = 0;
  let fannedOut = 0;
  for (const loginMode of ["server", "account"] as const) {
    for (const preferred of [LAUNCH.id, null, "server-x"]) {
      for (const search of searches) {
        for (const a of STATES) for (const b of STATES) for (const c of STATES) {
          const states = { [ALPHA.id]: a, [LAUNCH.id]: b, [GAMMA.id]: c };
          const label = JSON.stringify({ loginMode, preferred, search, states });
          serve(states, loginMode);
          const every = await lookUpSignInApp({ clientId: "orbital-notes", scope: "openid profile" }, IDS);
          const asked = serve(states, loginMode);
          const lookups = await host(search, preferred);
          assert.deepEqual(decision(search, lookups, preferred), decision(search, every, preferred), label);
          if (asked.length === 1) alone += 1;
          else {
            fannedOut += 1;
            assert.deepEqual(lookups, every, `${label}: every Server's lookups, in the Servers' order`);
            assert.deepEqual([...asked].sort(), [...IDS].sort(), `${label}: each Server asked once`);
          }
        }
      }
    }
  }
  // Both ways are taken (the sweep proves something about each).
  assert.ok(alone > 1000 && fannedOut > 1000, `alone ${alone}, fanned out ${fannedOut}`);
});

test("Server mode, no Server named: the conversation's Server alone where the App is ready there", async () => {
  let asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" });
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { skip: { mode: "server", serverId: LAUNCH.id, name: "Orbital Notes" } });
  assert.deepEqual(asked, [LAUNCH.id]);

  // Ready there with no consent (or one that does not cover the scopes): the sheet, still asking it alone.
  for (const state of ["none", "partial"] as const) {
    asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: state, [GAMMA.id]: "covered" });
    assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" }, state);
    assert.deepEqual(asked, [LAUNCH.id], state);
  }

  // Not ready there (suspended): the one Server whose consent covers it, which only every lookup can tell.
  asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "suspended", [GAMMA.id]: "none" });
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { skip: { mode: "server", serverId: ALPHA.id, name: "Orbital Notes" } });
  assert.deepEqual(asked.slice(0, 1), [LAUNCH.id]);
  assert.equal(asked.length, 3);
  asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "suspended", [GAMMA.id]: "covered" });
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" }, "two Servers cover it: not one");
  assert.equal(asked.length, 3);
});

test("the conversation's Server not registered with the address, refusing or failing: every other Server is asked, the first answer kept", async () => {
  for (const state of ["elsewhere", "refused", "error"] as const) {
    const asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: state, [GAMMA.id]: "elsewhere" });
    const lookups = await host(BASE, LAUNCH.id);
    assert.deepEqual(decision(BASE, lookups, LAUNCH.id), { skip: { mode: "server", serverId: ALPHA.id, name: "Orbital Notes" } }, state);
    assert.deepEqual(asked, [LAUNCH.id, ALPHA.id, GAMMA.id], `${state}: the conversation's first, then the others, each once`);
  }
  // Registered nowhere: refused, as before.
  serve({ [ALPHA.id]: "elsewhere", [LAUNCH.id]: "elsewhere", [GAMMA.id]: "refused" });
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { refused: true });
});

test("a request naming a Server (by slug or id): that Server first, and alone; one naming none of the person's: the conversation's", async () => {
  for (const hint of ["alpha", "server-a"]) {
    const search = `${BASE}&server=${hint}`;
    let asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" });
    assert.deepEqual(decision(search, await host(search, LAUNCH.id), LAUNCH.id), { skip: { mode: "server", serverId: ALPHA.id, name: "Orbital Notes" } });
    assert.deepEqual(asked, [ALPHA.id], hint);
    asked = serve({ [ALPHA.id]: "suspended", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" });
    assert.deepEqual(decision(search, await host(search, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" }, "not ready on the Server it names");
    assert.deepEqual(asked, [ALPHA.id], hint);
  }
  const nobody = `${BASE}&server=nobody`;
  const asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" });
  assert.deepEqual(decision(nobody, await host(nobody, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" });
  assert.deepEqual(asked, [LAUNCH.id]);
});

test("account mode: a covering consent, or a request naming a Server, decides on the first answer; one not ready there asks the others", async () => {
  let asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" }, "account");
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { skip: { mode: "account", name: "Orbital Notes" } });
  assert.deepEqual(asked, [LAUNCH.id]);

  const named = `${BASE}&server=alpha`;
  asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" }, "account");
  assert.deepEqual(decision(named, await host(named, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" }, "a Server named: the sheet");
  assert.deepEqual(asked, [ALPHA.id]);

  asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "suspended", [GAMMA.id]: "none" }, "account");
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { skip: { mode: "account", name: "Orbital Notes" } }, "covered where it is ready");
  assert.equal(asked.length, 3);
  asked = serve({ [ALPHA.id]: "none", [LAUNCH.id]: "none", [GAMMA.id]: "none" }, "account");
  assert.deepEqual(decision(BASE, await host(BASE, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" });
  assert.equal(asked.length, 3, "no covering consent here: another Server may hold one where the App is ready");
});

test("the App asking to confirm again: the sheet on the first answer that is registered with the address", async () => {
  const search = `${BASE}&prompt=consent`;
  const asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" });
  assert.deepEqual(decision(search, await host(search, LAUNCH.id), LAUNCH.id), { sheet: "Orbital Notes" });
  assert.deepEqual(asked, [LAUNCH.id]);
});

test("no conversation's Server among the person's, or a request naming more than one: every Server at once, as before", async () => {
  for (const [preferred, servers] of [[null, SERVERS], ["server-x", SERVERS]] as const) {
    assert.equal(firstSignInLookupServer({ setupSearch: BASE }, servers, preferred), null);
  }
  const clash = [ALPHA, LAUNCH, { id: "server-d", slug: "server-a" }];
  assert.equal(firstSignInLookupServer({ setupSearch: `${BASE}&server=server-a` }, clash, LAUNCH.id), null);
  const asked = serve({ [ALPHA.id]: "covered", [LAUNCH.id]: "covered", [GAMMA.id]: "covered" });
  await host(BASE, null);
  assert.deepEqual([...asked].sort(), [...IDS].sort());
});

test("an App with several return URLs: the request may name any of them, exactly; an older server's answer is its one returnUrl", () => {
  const lookup = (client: Partial<SignInLookup["client"]>): SignInLookup => ({ serverId: "s1", client: { name: "App", returnUrl: null, ...client } as SignInLookup["client"] });
  const several = [lookup({ returnUrl: "https://a.example.test/cb", returnUrls: ["https://a.example.test/cb", "https://b.example.test/cb"] })];
  assert.equal(isRegisteredReturnAddress("https://b.example.test/cb", registeredReturnAddresses(several)), true);
  assert.equal(isRegisteredReturnAddress("https://b.example.test/cb/more", registeredReturnAddresses(several)), false);
  const older = [lookup({ returnUrl: "https://a.example.test/cb" })];
  assert.equal(isRegisteredReturnAddress("https://a.example.test/cb", registeredReturnAddresses(older)), true);
  assert.equal(isRegisteredReturnAddress("https://b.example.test/cb", registeredReturnAddresses(older)), false);
});

test("the request and the registered address are compared in canonical form, as the server compares them", () => {
  // The server stores `http://localhost:3000` as `http://localhost:3000/`; the App keeps sending its own spelling.
  assert.equal(isRegisteredReturnAddress("http://localhost:3000", ["http://localhost:3000/"]), true);
  assert.equal(isRegisteredReturnAddress("https://APP.example.test:443/cb", ["https://app.example.test/cb"]), true);
  assert.equal(isRegisteredReturnAddress("https://app.example.test/cb", ["https://app.example.test/cb/"]), false, "a path is never a prefix");
  assert.equal(isRegisteredReturnAddress("https://app.example.test/cb/more", ["https://app.example.test/cb"]), false);
  assert.equal(isRegisteredReturnAddress("not a url", ["not a url"]), true, "a text that is no URL compares as itself");
  assert.equal(isRegisteredReturnAddress("", [""]), false);
});
