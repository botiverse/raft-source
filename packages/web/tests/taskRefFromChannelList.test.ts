import assert from "node:assert/strict";
import api from "../src/api/client";
import { useTaskStore } from "../src/store/taskStore";
import { fetchRefTask, resetTaskRefLookupsForTest } from "../src/components/task/useTaskRefTask";

// Opening a channel reads its task list (GET /tasks/channel/:id) while the
// messages' `#7` refs render. A ref waits for that list instead of reading its
// task by number; it reads by number only when the list does not hold it.

const originalGet = api.get.bind(api);
let gets: string[] = [];
let pending: Array<{ url: string; resolve: (value: unknown) => void }> = [];

beforeEach(() => {
  gets = [];
  pending = [];
  resetTaskRefLookupsForTest();
  useTaskStore.setState(useTaskStore.getInitialState(), true);
  api.get = ((url: string) => {
    gets.push(url);
    return new Promise((resolve) => pending.push({ url, resolve }));
  }) as typeof api.get;
});

afterEach(() => {
  api.get = originalGet;
});

function task(channelId: string, taskNumber: number) {
  return { id: `t-${channelId}-${taskNumber}`, channelId, taskNumber, title: "t", status: "todo" };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

test("refs rendered while the channel's task list loads use the list: no read by number", async () => {
  const list = useTaskStore.getState().loadTasks("c1");
  const refs = [fetchRefTask("c1:1", "c1", 1), fetchRefTask("c1:2", "c1", 2)];
  await flush();
  assert.deepEqual(gets, ["/tasks/channel/c1"]);
  pending.shift()!.resolve({ data: { tasks: [task("c1", 1), task("c1", 2)] } });
  await list;
  await Promise.all(refs);
  assert.deepEqual(gets, ["/tasks/channel/c1"]);
});

test("a ref whose effect runs before the page starts the list read (same commit) still waits for it", async () => {
  const ref = fetchRefTask("c1:1", "c1", 1);
  const list = useTaskStore.getState().loadTasks("c1");
  await flush();
  assert.deepEqual(gets, ["/tasks/channel/c1"]);
  pending.shift()!.resolve({ data: { tasks: [task("c1", 1)] } });
  await list;
  await ref;
  assert.deepEqual(gets, ["/tasks/channel/c1"]);
});

test("a task the list does not hold (another channel's, or not in the answer) is read by number", async () => {
  const list = useTaskStore.getState().loadTasks("c1");
  const missing = fetchRefTask("c1:9", "c1", 9);
  const other = fetchRefTask("c2:3", "c2", 3);
  await flush();
  assert.deepEqual(gets, ["/tasks/channel/c1", "/tasks/channel/c2/number/3"]);
  pending.shift()!.resolve({ data: { tasks: [task("c1", 1)] } });
  await list;
  await flush();
  assert.deepEqual(gets, ["/tasks/channel/c1", "/tasks/channel/c2/number/3", "/tasks/channel/c1/number/9"]);
  for (const read of pending.splice(0)) read.resolve({ data: { task: task(read.url.includes("c2") ? "c2" : "c1", read.url.includes("c2") ? 3 : 9) } });
  await Promise.all([missing, other]);
});

test("no list read at all: the ref reads by number as before", async () => {
  const ref = fetchRefTask("c1:4", "c1", 4);
  await flush();
  assert.deepEqual(gets, ["/tasks/channel/c1/number/4"]);
  pending.shift()!.resolve({ data: { task: task("c1", 4) } });
  await ref;
});
