// Worker v1: the daemon tells a Worker's task closed by a person from the
// task conversation's status line, read back with shared parseTaskStatusLine /
// taskClosingLifecycleLine. Whatever words the Server writes the line with,
// every line it writes must read back as the status and actor it was written
// for (a rewording that the reader no longer understands turns this red).
import assert from "node:assert/strict";
import { parseTaskStatusLine, taskClosingLifecycleLine } from "@botiverse/raft-shared";
import { buildTaskStatusChangeNotice } from "./messageService";

const STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "closed"] as const;
const ACTORS = ["Bob", "Bob Lee", "张三", "O'Brien (ops)"];
const TITLES = ["Plan the DB migration", "Cody moved #3 to Done", "a title\nwith a line break", "x".repeat(400), "quotes \"inside\" it"];

test("every status line the Server writes reads back as its status and actor; done and closed close the task", () => {
  for (const status of STATUSES) {
    for (const actor of ACTORS) {
      for (const title of TITLES) {
        const line = buildTaskStatusChangeNotice(actor, 7, title, status, status === "backlog" ? "waits for the server-side record" : undefined).content;
        assert.deepEqual(parseTaskStatusLine(line), { actorName: actor, taskNumber: 7, status }, line);
        assert.deepEqual(
          taskClosingLifecycleLine({ sender_type: "system", content: line }),
          { closed: status === "done" || status === "closed", actorName: actor },
          line,
        );
      }
    }
  }
});

test("a move to backlog without a reason, and a status the reader does not know, still read back", () => {
  assert.deepEqual(parseTaskStatusLine(buildTaskStatusChangeNotice("Martin", 25, "Plan", "backlog").content), { actorName: "Martin", taskNumber: 25, status: "backlog" });
  const unknown = buildTaskStatusChangeNotice("Bob", 7, "Plan", "some_future_status").content;
  assert.deepEqual(parseTaskStatusLine(unknown), { actorName: "Bob", taskNumber: 7, status: "some_future_status" });
  assert.equal(taskClosingLifecycleLine({ sender_type: "system", content: unknown })?.closed, false);
});
