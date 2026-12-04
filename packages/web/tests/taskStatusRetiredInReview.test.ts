import { describe, expect, it } from "vitest";

import type { Task } from "../src/store/taskStore";
import { getTaskStatusOptions } from "../src/components/task/taskStatusUi";

function optionIds(fields: Partial<Task>) {
  const task = { status: "in_progress", isLegacy: false, ...fields } as Task;
  return getTaskStatusOptions(task, undefined, false).map((option) => option.id);
}

describe("getTaskStatusOptions: in_review is retired for task v2", () => {
  it("is not offered on a task v2 task", () => {
    expect(optionIds({})).toEqual(["backlog", "todo", "in_progress", "done", "closed"]);
  });

  it("stays the current option of a task still in it", () => {
    expect(optionIds({ status: "in_review" })).toContain("in_review");
  });

  it("is offered as before on a legacy task", () => {
    expect(optionIds({ isLegacy: true })).toContain("in_review");
  });
});

describe("getTaskStatusOptions: backlog is task v2 only, by the predicate that retires in_review", () => {
  it("is offered on a task v2 task, first, from any status", () => {
    expect(optionIds({ status: "todo" })[0]).toBe("backlog");
    expect(optionIds({ status: "done" })).toContain("backlog");
    expect(optionIds({ status: "in_review" })).toContain("backlog");
  });

  it("is not offered on a legacy task", () => {
    expect(optionIds({ isLegacy: true })).not.toContain("backlog");
  });

  it("stays the current option of a legacy task already in it", () => {
    expect(optionIds({ status: "backlog", isLegacy: true })).toContain("backlog");
  });
});
