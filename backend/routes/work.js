import { Router } from "express";
import mongoose from "mongoose";
import WorkItem from "../models/WorkItem.js";
import Project from "../models/Project.js";
import User from "../models/User.js";
import Ticket from "../models/Ticket.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);

function publish(req, projectId) {
  req.app.get("io").to(`project:${projectId}`).emit("project:changed", { projectId: String(projectId) });
}

async function syncProjectStatus(projectId) {
  const items = await WorkItem.find({ projectId }).select("_id parentId status progress ticketReview");
  if (!items.length) {
    await Project.updateOne({ _id: projectId }, { $set: { status: "planning" } });
    return;
  }
  const children = new Map();
  for (const item of items) {
    const key = String(item.parentId || "");
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(item);
  }
  const progressOf = item => {
    const descendants = children.get(String(item._id)) || [];
    if (descendants.length) return descendants.reduce((sum, child) => sum + progressOf(child), 0) / descendants.length;
    if (item.ticketReview && item.progress === 100) return 100;
    return item.status === "done" ? 100 : Math.max(0, Math.min(100, Number(item.progress) || 0));
  };
  const roots = children.get("") || [];
  const progress = roots.length ? roots.reduce((sum, item) => sum + progressOf(item), 0) / roots.length : 0;
  await Project.updateOne({ _id: projectId }, { $set: { status: progress >= 100 ? "completed" : "active" } });
}

async function syncAncestorStatuses(item) {
  const items = await WorkItem.find({ projectId: item.projectId }).select("_id parentId status progress ticketReview completedAt");
  const byId = new Map(items.map(entry => [String(entry._id), entry]));
  const children = new Map();
  for (const entry of items) {
    const key = String(entry.parentId || "");
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(entry);
  }
  const progressOf = entry => {
    const descendants = children.get(String(entry._id)) || [];
    if (!descendants.length) return entry.status === "done" ? 100 : 0;
    return descendants.reduce((sum, child) => sum + progressOf(child), 0) / descendants.length;
  };

  let parentId = item.parentId;
  while (parentId) {
    const parent = byId.get(String(parentId));
    if (!parent) break;
    const descendants = children.get(String(parent._id)) || [];
    const progress = descendants.length
      ? Math.round(descendants.reduce((sum, child) => sum + progressOf(child), 0) / descendants.length)
      : 0;
    parent.progress = progress;
    parent.status = progress === 100 ? "done" : "in-progress";
    parent.completedAt = progress === 100 ? (parent.completedAt || new Date()) : null;
    await parent.save();
    parentId = parent.parentId;
  }
}

async function getProjectAccess(projectId, user) {
  const project = await Project.findById(projectId);
  if (!project) return { error: 404, message: "Project not found." };
  if (user.role === "manager" && String(project.managerId) === String(user._id)) return { project, scope: "manager" };
  if (user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id))) return { project, scope: "lead" };
  const assigned = await WorkItem.exists({ projectId, assigneeId: user._id });
  if (user.role === "member" && assigned) return { project, scope: "member" };
  return { error: 403, message: "You do not have access to this project." };
}

router.post("/", async (req, res) => {
  const { projectId, parentId, title, description, assigneeId, dueDate, priority } = req.body;
  if (!mongoose.isValidObjectId(projectId) || !mongoose.isValidObjectId(assigneeId) || !String(title || "").trim() || String(title).trim().length > 160 || String(description || "").length > 3000)
    return res.status(400).json({ message: "Project and task title are required." });
  const access = await getProjectAccess(projectId, req.user);
  if (access.error) return res.status(access.error).json({ message: access.message });

  let parent = null;
  let type = "milestone";
  if (parentId) {
    if (!mongoose.isValidObjectId(parentId)) return res.status(400).json({ message: "Invalid parent task." });
    parent = await WorkItem.findOne({ _id: parentId, projectId });
    if (!parent) return res.status(404).json({ message: "Parent task not found." });
    let depth = 1;
    let ancestor = parent;
    while (ancestor.parentId && depth < 8) {
      ancestor = await WorkItem.findOne({ _id: ancestor.parentId, projectId }).select("parentId");
      if (!ancestor) break;
      depth++;
    }
    if (depth >= 8) return res.status(400).json({ message: "Work breakdown is limited to 8 levels." });
    if (parent.status === "done") return res.status(409).json({ message: "Reopen the parent before adding child work." });
    type = parent.type === "milestone" ? "task" : "subtask";
    if (req.user.role === "manager" && access.scope === "manager") {
      // Managers may delegate directly to a lead or create work beneath their own project work.
    } else if (req.user.role === "lead" && access.scope === "lead") {
      if (String(parent.assigneeId) !== String(req.user._id))
        return res.status(403).json({ message: "A lead can only break down work assigned to them." });
    } else if (req.user.role === "member" && access.scope === "member") {
      if (String(parent.assigneeId) !== String(req.user._id))
        return res.status(403).json({ message: "You can only create subtasks under work assigned to you." });
    }
  } else if (req.user.role !== "manager") {
    return res.status(403).json({ message: "Only managers can create top-level project work." });
  }

  if (dueDate && Number.isNaN(Date.parse(dueDate))) return res.status(400).json({ message: "Enter a valid due date." });
  const assignee = await User.findOne({ _id: assigneeId, active: true });
  if (!assignee) return res.status(400).json({ message: "Choose an active team member." });
  if (req.user.role === "manager") {
    if (assignee.role !== "lead" || String(assignee.managerId) !== String(req.user._id))
      return res.status(403).json({ message: "Managers assign project work to their team leads." });
  } else if (req.user.role === "lead") {
    const assigningToSelf = String(assignee._id) === String(req.user._id);
    const assigningToMember = assignee.role === "member" && String(assignee.leadId) === String(req.user._id);
    if (!assigningToSelf && !assigningToMember)
      return res.status(403).json({ message: "Team leads can assign subtasks to themselves or their own team members." });
  } else if (String(assignee._id) !== String(req.user._id)) {
    return res.status(403).json({ message: "Members can create subtasks for themselves only." });
  }

  if (req.user.role === "manager" && assignee.role === "lead" && !access.project.teamLeadIds.some(id => String(id) === String(assignee._id))) {
    access.project.teamLeadIds.push(assignee._id);
    await access.project.save();
  }

  const item = await WorkItem.create({
    projectId, parentId: parent?._id || null, title: String(title).trim(),
    description: String(description || "").trim(), type,
    assigneeId: assignee._id, assignedBy: req.user._id, createdBy: req.user._id,
    dueDate: dueDate || undefined, priority: ["low", "medium", "high", "urgent"].includes(priority) ? priority : "medium"
  });
  await syncProjectStatus(projectId);
  publish(req, projectId);
  res.status(201).json({ item });
});

router.patch("/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Task not found." });
  const item = await WorkItem.findById(req.params.id);
  if (!item) return res.status(404).json({ message: "Task not found." });
  const access = await getProjectAccess(item.projectId, req.user);
  if (access.error) return res.status(access.error).json({ message: access.message });
  const isAssignee = String(item.assigneeId) === String(req.user._id);
  const isManager = access.scope === "manager";
  const isLead = access.scope === "lead" && isAssignee;
  if (!isManager && !isLead && !isAssignee)
    return res.status(403).json({ message: "You cannot edit this task." });

  if (req.body.title !== undefined) {
    const title = String(req.body.title).trim();
    if (!title || title.length > 160) return res.status(400).json({ message: "Task title must be 1–160 characters." });
    item.title = title;
  }
  if (req.body.description !== undefined) {
    if (String(req.body.description).length > 3000) return res.status(400).json({ message: "Task description must be 3,000 characters or fewer." });
    item.description = String(req.body.description).trim();
  }
  if (req.body.priority !== undefined && ["low", "medium", "high", "urgent"].includes(req.body.priority)) item.priority = req.body.priority;
  if (req.body.status === "done" || Number(req.body.progress) === 100) {
    const hasIncompleteDescendants = async id => {
      const children = await WorkItem.find({ parentId: id }).select("_id status");
      for (const child of children) {
        if (child.status !== "done" || await hasIncompleteDescendants(child._id)) return true;
      }
      return false;
    };
    if (await hasIncompleteDescendants(item._id))
      return res.status(409).json({ message: "Complete all child tasks before completing this item." });
  }
  if (req.body.status !== undefined && ["todo", "in-progress", "review", "done"].includes(req.body.status)) {
    const hasOpenTicket = await Ticket.exists({ status: "open", $or: [{ workItemId: item._id }, { workItemIds: item._id }] });
    item.status = hasOpenTicket ? "review" : req.body.status;
    if (item.status === "done") item.progress = 100;
    if (item.status === "todo") item.progress = 0;
    item.completedAt = item.status === "done" ? new Date() : null;
  }
  if (req.body.progress !== undefined && req.body.status !== "done") {
    const progress = Number(req.body.progress);
    if (!Number.isInteger(progress) || progress < 0 || progress > 100)
      return res.status(400).json({ message: "Progress must be a whole number from 0 to 100." });
    const hasOpenTicket = await Ticket.exists({ status: "open", $or: [{ workItemId: item._id }, { workItemIds: item._id }] });
    item.progress = progress;
    if (hasOpenTicket) { item.status = "review"; if (!item.ticketReview) item.progress = 0; }
    else if (progress === 100) { item.status = "done"; item.completedAt = new Date(); }
    else { item.status = "in-progress"; item.completedAt = null; }
  }
  if (req.body.dueDate !== undefined) { if (req.body.dueDate && Number.isNaN(Date.parse(req.body.dueDate))) return res.status(400).json({ message: "Enter a valid due date." }); item.dueDate = req.body.dueDate || null; }
  await item.save();
  await syncAncestorStatuses(item);
  await syncProjectStatus(item.projectId);
  publish(req, item.projectId);
  res.json({ item });
});

router.delete("/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Task not found." });
  const item = await WorkItem.findById(req.params.id);
  if (!item) return res.status(404).json({ message: "Task not found." });
  const access = await getProjectAccess(item.projectId, req.user);
  if (access.error) return res.status(access.error).json({ message: access.message });
  if (access.scope !== "manager" && !(access.scope === "lead" && String(item.assigneeId) === String(req.user._id)))
    return res.status(403).json({ message: "Only the manager or responsible lead can remove this work." });
  const descendants = async id => {
    const children = await WorkItem.find({ parentId: id }).select("_id");
    for (const child of children) await descendants(child._id);
    await WorkItem.deleteMany({ parentId: id });
  };
  await descendants(item._id);
  await item.deleteOne();
  await syncProjectStatus(item.projectId);
  publish(req, item.projectId);
  res.json({ success: true });
});

export default router;