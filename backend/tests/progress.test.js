import test from "node:test";
import assert from "node:assert/strict";
import { calculateProgress } from "../utils/progress.js";

test("rolls progress up through multiple task levels", () => {
  const items = [
    { _id: "root", parentId: null, status: "todo", progress: 0 },
    { _id: "branch", parentId: "root", status: "in-progress", progress: 0 },
    { _id: "leaf-done", parentId: "branch", status: "done", progress: 100 },
    { _id: "leaf-open", parentId: "branch", status: "todo", progress: 0 },
    { _id: "other-done", parentId: "root", status: "done", progress: 100 }
  ];

  const result = calculateProgress(items, []);
  const updates = new Map(result.updates.map(update => [String(update.item._id), update]));

  assert.equal(updates.get("branch").progress, 50);
  assert.equal(updates.get("root").progress, 75);
  assert.equal(updates.get("branch").status, "in-progress");
  assert.equal(updates.get("root").status, "in-progress");
  assert.equal(result.progress, 75);
});

test("open and resolved tickets contribute to linked task progress", () => {
  const items = [
    { _id: "root", parentId: null, status: "todo", progress: 0 },
    { _id: "leaf", parentId: "root", status: "done", progress: 100 }
  ];
  const ticket = { _id: "ticket", workItemId: "leaf", workItemIds: ["leaf"], status: "open" };

  const openResult = calculateProgress(items, [ticket]);
  const openUpdates = new Map(openResult.updates.map(update => [String(update.item._id), update]));
  assert.equal(openUpdates.get("leaf").progress, 0);
  assert.equal(openUpdates.get("leaf").status, "review");
  assert.equal(openResult.progress, 0);

  const resolvedResult = calculateProgress(items, [{ ...ticket, status: "resolved" }]);
  const resolvedUpdates = new Map(resolvedResult.updates.map(update => [String(update.item._id), update]));
  assert.equal(resolvedUpdates.get("leaf").progress, 100);
  assert.equal(resolvedUpdates.get("leaf").status, "done");
  assert.equal(resolvedResult.progress, 100);
});

test("reopening a leaf decreases every ancestor's progress", () => {
  const items = [
    { _id: "root", parentId: null, status: "done", progress: 100 },
    { _id: "child", parentId: "root", status: "todo", progress: 0 }
  ];

  const result = calculateProgress(items, []);
  const root = result.updates.find(update => String(update.item._id) === "root");
  assert.equal(root.progress, 0);
  assert.equal(root.status, "in-progress");
  assert.equal(result.progress, 0);
});

test("counts a linked ticket once when both legacy and array references exist", () => {
  const items = [{ _id: "leaf", parentId: null, status: "done", progress: 100 }];
  const ticket = { workItemId: "leaf", workItemIds: ["leaf"], status: "open" };
  const result = calculateProgress(items, [ticket]);
  assert.equal(result.updates.length, 1);
  assert.equal(result.progress, 0);
});

test("parent completes at 100 percent and reopens when new child work is added", () => {
  const completed = calculateProgress([
    { _id: "parent", parentId: null, status: "todo", progress: 0 },
    { _id: "first", parentId: "parent", status: "done", progress: 100 }
  ], []);
  const completedParent = completed.updates.find(update => String(update.item._id) === "parent");
  assert.equal(completedParent.progress, 100);
  assert.equal(completedParent.status, "done");

  const reopened = calculateProgress([
    { _id: "parent", parentId: null, status: "done", progress: 100 },
    { _id: "first", parentId: "parent", status: "done", progress: 100 },
    { _id: "new-child", parentId: "parent", status: "todo", progress: 0 }
  ], []);
  const reopenedParent = reopened.updates.find(update => String(update.item._id) === "parent");
  assert.equal(reopenedParent.progress, 50);
  assert.equal(reopenedParent.status, "in-progress");
});

test("unassigned project-level tickets block completion until resolved or linked", () => {
  const items = [{ _id: "root", parentId: null, status: "done", progress: 100 }];
  const open = calculateProgress(items, [{ _id: "ticket", status: "open" }]);
  assert.equal(open.progress, 50);

  const resolved = calculateProgress(items, [{ _id: "ticket", status: "resolved" }]);
  assert.equal(resolved.progress, 100);

  const emptyProject = calculateProgress([], [{ _id: "ticket", status: "open" }]);
  assert.equal(emptyProject.progress, 0);
});

test("subtasks contribute only zero or one hundred percent", () => {
  const items = [
    { _id: "root", parentId: null, type: "milestone", status: "todo", progress: 0 },
    { _id: "subtask", parentId: "root", type: "subtask", status: "in-progress", progress: 65 }
  ];
  assert.equal(calculateProgress(items, []).progress, 0);

  items[1].status = "done";
  items[1].progress = 100;
  assert.equal(calculateProgress(items, []).progress, 100);
});

test("review status never counts as completed work", () => {
  const result = calculateProgress([
    { _id: "root", parentId: null, status: "review", progress: 100 }
  ], []);
  assert.equal(result.progress, 0);
});
