import { Router } from "express";
import mongoose from "mongoose";
import Ticket from "../models/Ticket.js";
import WorkItem from "../models/WorkItem.js";
import Project from "../models/Project.js";
import User from "../models/User.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);

async function projectAccess(projectId, user) {
  const project = await Project.findById(projectId);
  if (!project) return { error: 404, message: "Project not found." };
  if (user.role === "manager" && String(project.managerId) === String(user._id)) return { project, scope: "manager" };
  if (user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id))) return { project, scope: "lead" };
  if (user.role === "member" && await WorkItem.exists({ projectId, assigneeId: user._id })) return { project, scope: "member" };
  return { error: 403, message: "You do not have access to this project." };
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

function publish(req, projectId) {
  req.app.get("io").to(`project:${projectId}`).emit("project:changed", { projectId: String(projectId) });
}

router.get("/", async (req, res) => {
  const { projectId } = req.query;
  if (!mongoose.isValidObjectId(projectId)) return res.status(400).json({ message: "A valid project is required." });
  const access = await projectAccess(projectId, req.user);
  if (access.error) return res.status(access.error).json({ message: access.message });
  const filter = { projectId };
  if (access.scope === "manager") filter.managerId = req.user._id;
  else if (access.scope === "member") filter.$or = [{ employeeId: req.user._id }, { raisedBy: req.user._id }, { workItemIds: { $in: await WorkItem.find({ projectId, assigneeId: req.user._id }).distinct("_id") } }];
  const progressTickets = [];
  const tickets = await Ticket.find(filter)
    .populate("raisedBy", "name role")
    .populate("employeeId", "name role")
    .populate("leadId", "name role")
    .populate("resolvedBy", "name role")
    .populate("workItemId", "title type").populate("workItemIds", "title type")
    .sort({ status: 1, createdAt: -1 });
  res.json({ tickets, progressTickets });
});

router.post("/", async (req, res) => {
  const { projectId, workItemId } = req.body;
  const priority = ["low", "medium", "high", "urgent"].includes(req.body.priority) ? req.body.priority : "medium";
  const title = String(req.body.title || "").trim();
  const description = String(req.body.description || "").trim();
  if (!mongoose.isValidObjectId(projectId) || title.length < 4 || title.length > 140 || description.length < 8 || description.length > 3000)
    return res.status(400).json({ message: "Choose a project and enter a clear title and description." });
  const access = await projectAccess(projectId, req.user);
  if (access.error) return res.status(access.error).json({ message: access.message });

  if (access.scope === "manager") {
    const ticket = await Ticket.create({ projectId, title, description, priority, raisedBy: req.user._id, managerId: req.user._id });
    publish(req, projectId);
    const populated = await Ticket.findById(ticket._id).populate("raisedBy", "name role");
    return res.status(201).json({ ticket: populated });
  }
  if (!mongoose.isValidObjectId(workItemId))
    return res.status(400).json({ message: "Select the related task." });
  const item = await WorkItem.findOne({ _id: workItemId, projectId });
  if (!item) return res.status(404).json({ message: "Task not found in this project." });
  const assignee = await User.findById(item.assigneeId);
  if (!assignee || !assignee.active) return res.status(400).json({ message: "Task assignee is unavailable." });
  if (access.scope === "member" && String(item.assigneeId) !== String(req.user._id))
    return res.status(403).json({ message: "You can raise tickets only for work assigned to you." });
  if (access.scope === "lead" && String(item.assigneeId) !== String(req.user._id) &&
      !(assignee.role === "member" && String(assignee.leadId) === String(req.user._id)))
    return res.status(403).json({ message: "You can raise tickets only for your own work or your team's work." });
  const leadId = assignee.role === "lead" ? assignee._id : assignee.leadId;
  const managerId = assignee.role === "manager" ? assignee._id : assignee.managerId;
  if (!leadId || !managerId) return res.status(409).json({ message: "The task assignee has no complete reporting chain." });
  const ticket = await Ticket.create({ projectId, workItemId, workItemIds: [workItemId], title, description, priority, raisedBy: req.user._id, employeeId: assignee._id, leadId, managerId });
  item.status = "review"; item.progress = 0; item.completedAt = null; await item.save();
  await syncProjectStatus(projectId);
  publish(req, projectId);
  const populated = await Ticket.findById(ticket._id).populate("raisedBy", "name role").populate("employeeId", "name role")
    .populate("leadId", "name role").populate("workItemId", "title type").populate("workItemIds", "title type");
  res.status(201).json({ ticket: populated });
});

router.patch("/:id/assign", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Ticket not found." });
  const ticket = await Ticket.findById(req.params.id);
  if (!ticket) return res.status(404).json({ message: "Ticket not found." });
  if (req.user.role !== "lead") return res.status(403).json({ message: "Only team leads can assign tickets." });
  const project = await Project.findById(ticket.projectId);
  if (!project || !project.teamLeadIds.some(id => String(id) === String(req.user._id)))
    return res.status(403).json({ message: "You are not a lead on this project." });
  if (ticket.status !== "open") return res.status(409).json({ message: "Only open tickets can be assigned." });
  const ids = Array.isArray(req.body.workItemIds) ? [...new Set(req.body.workItemIds.map(String))] : [];
  if (!ids.length || ids.length > 50 || ids.some(id => !mongoose.isValidObjectId(id)))
    return res.status(400).json({ message: "Select one or more subtasks." });
  const items = await WorkItem.find({ _id: { $in: ids }, projectId: ticket.projectId, type: "subtask" }).populate("assigneeId", "role leadId");
  if (items.length !== ids.length || items.some(item => {
    const assignee = item.assigneeId;
    return !assignee || (String(assignee._id) !== String(req.user._id) &&
      !(assignee.role === "member" && String(assignee.leadId) === String(req.user._id)));
  })) return res.status(403).json({ message: "Choose only subtasks assigned to you or your team members." });
  const raisedBy = await User.findById(ticket.raisedBy).select("role");
  const preserveProgress = raisedBy?.role === "manager";
  ticket.workItemIds = items.map(item => item._id);
  ticket.workItemId = items[0]._id;
  ticket.leadId = req.user._id;
  ticket.employeeId = items[0].assigneeId._id;
  await ticket.save();
  for (const item of items) { item.status = "review"; item.ticketReview = preserveProgress; if (!preserveProgress) item.progress = 0; item.completedAt = null; await item.save(); }
  await syncProjectStatus(ticket.projectId);
  publish(req, ticket.projectId);
  const populated = await Ticket.findById(ticket._id).populate("raisedBy", "name role").populate("employeeId", "name role")
    .populate("leadId", "name role").populate("workItemId", "title type").populate("workItemIds", "title type");
  res.json({ ticket: populated });
});

router.patch("/:id/resolve", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Ticket not found." });
  const ticket = await Ticket.findById(req.params.id);
  if (!ticket) return res.status(404).json({ message: "Ticket not found." });
  const canResolve = req.user.role === "manager" && String(ticket.managerId) === String(req.user._id) ||
    req.user.role === "lead" && String(ticket.leadId) === String(req.user._id);
  if (!canResolve) return res.status(403).json({ message: "Only the responsible team lead or manager can resolve this ticket." });
  if (ticket.status === "resolved") return res.json({ ticket, unchanged: true });
  ticket.status = "resolved"; ticket.resolvedBy = req.user._id; ticket.resolvedAt = new Date(); await ticket.save();
  const linkedIds = ticket.workItemIds?.length ? ticket.workItemIds : (ticket.workItemId ? [ticket.workItemId] : []);
  for (const id of linkedIds) {
    const otherOpen = await Ticket.exists({ _id: { $ne: ticket._id }, status: "open", $or: [{ workItemId: id }, { workItemIds: id }] });
    if (!otherOpen) {
      const item = await WorkItem.findById(id);
      if (item && item.status === "review") { item.status = item.ticketReview && item.progress === 100 ? "done" : "in-progress"; item.ticketReview = false; item.completedAt = item.status === "done" ? (item.completedAt || new Date()) : null; await item.save(); }
    }
  }
  await syncProjectStatus(ticket.projectId);
  publish(req, ticket.projectId);
  const populated = await Ticket.findById(ticket._id).populate("raisedBy", "name role").populate("employeeId", "name role")
    .populate("leadId", "name role").populate("resolvedBy", "name role").populate("workItemId", "title type").populate("workItemIds", "title type");
  res.json({ ticket: populated });
});
export default router;