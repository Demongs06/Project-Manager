import WorkItem from "../models/WorkItem.js";
import Ticket from "../models/Ticket.js";
import Project from "../models/Project.js";

export function calculateProgress(items, tickets) {
  const children = new Map();
  const ticketsByItem = new Map();
  const managedItemIds = new Set();
  const itemIds = new Set(items.map(item => String(item._id)));
  const unassignedTickets = [];

  for (const item of items) {
    const parentId = String(item.parentId || "");
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(item);
  }

  for (const ticket of tickets) {
    const linkedIds = new Set([
      ...(ticket.workItemIds || []).map(id => String(id?._id || id)),
      ...(ticket.workItemId ? [String(ticket.workItemId?._id || ticket.workItemId)] : [])
    ]);
    const validLinkedIds = [...linkedIds].filter(id => itemIds.has(id));
    if (!validLinkedIds.length) unassignedTickets.push(ticket);
    for (const id of validLinkedIds) {
      if (!ticketsByItem.has(id)) ticketsByItem.set(id, []);
      ticketsByItem.get(id).push(ticket);
    }
  }

  const baseProgress = item => item.status === "done"
    ? 100
    : item.status === "review" || item.parentId ? 0
    : Math.max(0, Math.min(100, Number(item.progress) || 0));

  const progressOf = (item, visiting = new Set()) => {
    const id = String(item._id);
    if (visiting.has(id)) return baseProgress(item);

    const nextVisiting = new Set(visiting);
    nextVisiting.add(id);
    const childItems = children.get(id) || [];
    const linkedTickets = ticketsByItem.get(id) || [];
    const parts = [
      ...childItems.map(child => progressOf(child, nextVisiting)),
      ...linkedTickets.map(ticket => ticket.status === "resolved" ? 100 : 0)
    ];

    if (!parts.length) return baseProgress(item);
    return Math.round(parts.reduce((sum, value) => sum + value, 0) / parts.length);
  };

  const updates = [];
  for (const item of items) {
    const id = String(item._id);
    const childItems = children.get(id) || [];
    const linkedTickets = ticketsByItem.get(id) || [];
    if (!childItems.length && !linkedTickets.length) {
      const progress = baseProgress(item);
      const status = item.status === "done" || (progress === 100 && item.status !== "review")
        ? "done"
        : item.status === "todo" && progress > 0 ? "in-progress" : item.status;
      const completedAt = status === "done" ? (item.completedAt || new Date()) : null;
      if (item.progress !== progress || item.status !== status ||
          String(item.completedAt || "") !== String(completedAt || ""))
        updates.push({ item, progress, status, completedAt });
      continue;
    }

    managedItemIds.add(id);
    const progress = progressOf(item);
    const hasOpenTicket = linkedTickets.some(ticket => ticket.status === "open");
    const status = hasOpenTicket ? "review" : progress === 100 ? "done" : "in-progress";
    updates.push({ item, progress, status, completedAt: status === "done" ? (item.completedAt || new Date()) : null });
  }

  const roots = children.get("") || [];
  const projectParts = [
    ...roots.map(item => progressOf(item)),
    ...unassignedTickets.map(ticket => ticket.status === "resolved" ? 100 : 0)
  ];
  const progress = projectParts.length
    ? Math.round(projectParts.reduce((sum, value) => sum + value, 0) / projectParts.length)
    : 0;

  return { updates, progress, managedItemIds };
}

export async function syncProjectProgress(projectId) {
  const [items, tickets] = await Promise.all([
    WorkItem.find({ projectId }).select("_id parentId status progress completedAt type"),
    Ticket.find({ projectId }).select("workItemId workItemIds status")
  ]);

  const result = calculateProgress(items, tickets);
  if (!items.length && !tickets.length) {
    await Project.updateOne({ _id: projectId, status: { $ne: "planning" } }, { $set: { status: "planning" } });
    return result;
  }
  for (const update of result.updates) {
    const { item, progress, status, completedAt } = update;
    if (item.progress === progress && item.status === status &&
        String(item.completedAt || "") === String(completedAt || "")) continue;
    item.progress = progress;
    item.status = status;
    item.completedAt = completedAt;
    await item.save();
  }

  const status = result.progress === 100 ? "completed" : "active";
  await Project.updateOne(
    { _id: projectId, status: { $ne: status } },
    { $set: { status } }
  );
  return result;
}
