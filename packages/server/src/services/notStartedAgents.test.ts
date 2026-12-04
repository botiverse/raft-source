import assert from "node:assert/strict";

// The lookup runs after an assign or create has committed: a failed read must
// answer [] (the write's answer just lacks the notice), never throw, or the
// agent sees a done write as an error and retries it.
let selectFails = false;
vi.mock("../db/index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/index")>()),
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: async () => {
          if (selectFails) throw new Error("connection reset");
          return [
            { name: "kimmy", runtime: "kimi" },
            { name: "claudia", runtime: "claude" },
          ];
        },
      }),
    }),
  }),
}));

const { listNotStartedAgents } = await import("./notStartedAgents");

test("listNotStartedAgents lists only the agents on a retired runtime", async () => {
  selectFails = false;
  assert.deepEqual(await listNotStartedAgents(["a", "b"]), [{ name: "kimmy", reason: "runtime_retired", runtime: "Kimi CLI" }]);
});

test("listNotStartedAgents answers [] without reading for no agents", async () => {
  selectFails = true;
  assert.deepEqual(await listNotStartedAgents([]), []);
});

test("a failed lookup answers [] and logs, so a committed assign or create still answers ok", async () => {
  selectFails = true;
  const logged: unknown[][] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args); });
  try {
    assert.deepEqual(await listNotStartedAgents(["a"]), []);
  } finally {
    spy.mockRestore();
  }
  assert.equal(logged.length, 1);
  assert.match(String(logged[0]![0]), /notStartedAgents/);
});
