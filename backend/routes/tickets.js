import { Router } from "express";
import mongoose from "mongoose";
import Ticket from "../models/Ticket.js";
import WorkItem from "../models/WorkItem.js";
import Project from "../models/Project.js";
import User from "../models/User.js";
import { syncProjectProgress } from "../utils/progress.js";
import { requireAuth } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);

async function projectAccess(projectId, user) {
  const project = await Project.findById(projectId);
  if (!project) return { error: 404, message: "Project not found." };
  if (user.role === "manager" && String(project.managerId) === String(user._id)) return { project, scope: "manager" };
  if (user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id))) return { project, scope: "lead" };
  if (user.role === "member" && (
    await WorkItem.exists({ projectId, assigneeId: user._id }) ||
    await Ticket.exists({ projectId, $or: [{ raisedBy: user._id }, { employeeId: user._id }, { employeeIds: user._id }] })
  )) return { project, scope: "member" };
  return { error: 403, message: "You do not have access to this project." };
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
  else if (access.scope === "lead") filter.$or = [
    { leadId: req.user._id },
    { leadId: null, managerId: access.project.managerId, status: "open" }
  ];
  else if (access.scope === "member") {
    const assignedIds = await WorkItem.find({ projectId, assigneeId: req.user._id }).distinct("_id");
    filter.$or = [
      { employeeId: req.user._id },
      { employeeIds: req.user._id },
      { raisedBy: req.user._id },
      { workItemIds: { $in: assignedIds } },
      { workItemId: { $in: assignedIds } }
    ];
  }
  const tickets = await Ticket.find(filter)
    .populate("raisedBy", "name role")
    .populate("employeeId", "name role").populate("employeeIds", "name role")
    .populate("leadId", "name role")
    .populate("resolvedBy", "name role")
    .populate("workItemId", "title type").populate("workItemIds", "title type")
    .sort({ status: 1, createdAt: -1 });
  res.json({ tickets });
});

router.post("/", async (req, res) => {
  const { projectId, workItemId } = req.body;
  if (req.body.priority !== undefined && !["low", "medium", "high", "urgent"].includes(req.body.priority)) return res.status(400).json({ message: "Choose a valid ticket priority." });
  const priority = req.body.priority || "medium";
  const title = String(req.body.title || "").trim();
  const description = String(req.body.description || "").trim();
  if (!mongoose.isValidObjectId(projectId) || title.length < 4 || title.length > 140 || description.length < 8 || description.length > 3000)
    return res.status(400).json({ message: "Choose a project and enter a clear title and description." });
  const access = await projectAccess(projectId, req.user);
  if (access.error) return res.status(access.error).json({ message: access.message });

  if (access.scope === "manager") {
    const ticket = await Ticket.create({ projectId, title, description, priority, raisedBy: req.user._id, managerId: req.user._id });
    await syncProjectProgress(projectId);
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
  const ticket = await Ticket.create({ projectId, workItemId, workItemIds: [workItemId], title, description, priority, raisedBy: req.user._id, employeeId: assignee._id, employeeIds: [assignee._id], leadId, managerId });
  item.status = "review"; item.progress = 0; item.completedAt = null; await item.save();
  await syncProjectProgress(projectId);
  publish(req, projectId);
  const populated = await Ticket.findById(ticket._id).populate("raisedBy", "name role").populate("employeeId", "name role").populate("employeeIds", "name role")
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
  if (ticket.workItemId || ticket.workItemIds.length)
    return res.status(409).json({ message: "This ticket has already been assigned to work items." });
  if (ticket.leadId && String(ticket.leadId) !== String(req.user._id))
    return res.status(403).json({ message: "This ticket is already assigned to another team lead." });
  const ids = Array.isArray(req.body.workItemIds) ? [...new Set(req.body.workItemIds.map(String))] : [];
  if (!ids.length || ids.length > 50 || ids.some(id => !mongoose.isValidObjectId(id)))
    return res.status(400).json({ message: "Select one or more subtasks." });
  const items = await WorkItem.find({ _id: { $in: ids }, projectId: ticket.projectId, type: "subtask" }).populate("assigneeId", "role leadId");
  if (items.length !== ids.length || items.some(item => {
    const assignee = item.assigneeId;
    return !assignee || (String(assignee._id) !== String(req.user._id) &&
      !(assignee.role === "member" && String(assignee.leadId) === String(req.user._id)));
  })) return res.status(403).json({ message: "Choose only subtasks assigned to you or your team members." });
  ticket.workItemIds = items.map(item => item._id);
  ticket.workItemId = items[0]._id;
  ticket.leadId = req.user._id;
  ticket.employeeId = items[0].assigneeId._id;
  ticket.employeeIds = [...new Set(items.map(item => String(item.assigneeId._id)))];
  await ticket.save();
  await syncProjectProgress(ticket.projectId);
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
  await syncProjectProgress(ticket.projectId);
  publish(req, ticket.projectId);
  const populated = await Ticket.findById(ticket._id).populate("raisedBy", "name role").populate("employeeId", "name role")
    .populate("leadId", "name role").populate("resolvedBy", "name role").populate("workItemId", "title type").populate("workItemIds", "title type");
  res.json({ ticket: populated });
});
export default router;