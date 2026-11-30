import { Router } from "express";
import mongoose from "mongoose";
import Project from "../models/Project.js";
import User from "../models/User.js";
import WorkItem from "../models/WorkItem.js";
import Ticket from "../models/Ticket.js";
import { syncProjectProgress } from "../utils/progress.js";
import { requireAuth, allowRoles } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);

async function visibleProject(projectId, user) {
  const project = await Project.findById(projectId);
  if (!project) return null;
  if (user.role === "manager" && String(project.managerId) === String(user._id)) return project;
  if (user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id))) return project;
  if (user.role === "member") {
    const [assigned, hasTicket] = await Promise.all([
      WorkItem.exists({ projectId, assigneeId: user._id }),
      Ticket.exists({ projectId, $or: [{ raisedBy: user._id }, { employeeId: user._id }, { employeeIds: user._id }] })
    ]);
    if (assigned || hasTicket) return project;
  }
  return null;
}

router.get("/", async (req, res) => {
  let filter;
  if (req.user.role === "manager") filter = { managerId: req.user._id };
  else if (req.user.role === "lead") filter = { teamLeadIds: req.user._id };
  else if (req.user.role === "member") {
    const [workProjectIds, ticketProjectIds] = await Promise.all([
      WorkItem.distinct("projectId", { assigneeId: req.user._id }),
      Ticket.distinct("projectId", { $or: [{ raisedBy: req.user._id }, { employeeId: req.user._id }, { employeeIds: req.user._id }] })
    ]);
    filter = { _id: { $in: [...new Set([...workProjectIds, ...ticketProjectIds].map(String))] } };
  } else {
    return res.json({ projects: [] });
  }

  const visibleProjects = await Project.find(filter).select("_id");
  const ids = visibleProjects.map(project => project._id);
  await Promise.all(ids.map(projectId => syncProjectProgress(projectId)));

  const contactFields = req.user.role === "member" ? "name role" : "name email role";
  const projects = await Project.find({ _id: { $in: ids } })
    .populate("managerId", contactFields)
    .populate("teamLeadIds", contactFields)
    .sort({ updatedAt: -1 });
  res.json({ projects });
});

router.post("/", allowRoles("manager"), async (req, res) => {
  const name = String(req.body.name || "").trim();
  const description = String(req.body.description || "").trim();
  const startDate = req.body.startDate || undefined;
  const dueDate = req.body.dueDate || undefined;
  if (name.length < 2 || name.length > 120 || description.length > 2000 ||
      (startDate && Number.isNaN(Date.parse(startDate))) || (dueDate && Number.isNaN(Date.parse(dueDate))) ||
      (startDate && dueDate && Date.parse(startDate) > Date.parse(dueDate)))
    return res.status(400).json({ message: "Enter a valid project name, description and date range." });
  const project = await Project.create({
    name, description, managerId: req.user._id,
    startDate, dueDate
  });
  res.status(201).json({ project });
});

router.get("/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Project not found." });
  const project = await visibleProject(req.params.id, req.user);
  if (!project) return res.status(404).json({ message: "Project not found." });
  const { managedItemIds } = await syncProjectProgress(project._id);
  const refreshedProject = await Project.findById(project._id);
  const [allItems, members] = await Promise.all([
    WorkItem.find({ projectId: project._id }).populate("assigneeId", "name role leadId").populate("assignedBy", "name role").sort({ createdAt: 1 }),
    req.user.role === "member" ? [] : User.find({ $or: [{ _id: project.managerId }, { _id: { $in: project.teamLeadIds } }] }).select("name email role")
  ]);
  let items = allItems;
  if (req.user.role === "member") {
    const byId = new Map(allItems.map(item => [String(item._id), item]));
    const visibleIds = new Set();
    for (const item of allItems) {
      if (String(item.assigneeId?._id) !== String(req.user._id)) continue;
      let current = item;
      while (current && !visibleIds.has(String(current._id))) {
        visibleIds.add(String(current._id));
        current = byId.get(String(current.parentId || ""));
      }
    }
    items = allItems.filter(item => visibleIds.has(String(item._id)));
  }
  res.json({ project: refreshedProject, items: items.map(item => ({ ...item.toObject(), progressManaged: managedItemIds.has(String(item._id)) })), members });
});

router.post("/:id/leads", allowRoles("manager"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.body.userId)) return res.status(400).json({ message: "Choose a valid project and team lead." });
  const project = await Project.findOne({ _id: req.params.id, managerId: req.user._id });
  if (!project) return res.status(404).json({ message: "Project not found." });
  const lead = await User.findOne({ _id: req.body.userId, role: "lead", managerId: req.user._id });
  if (!lead) return res.status(400).json({ message: "Choose a team lead in your team." });
  if (!project.teamLeadIds.some(id => String(id) === String(lead._id))) project.teamLeadIds.push(lead._id);
  await project.save();
  res.json({ project });
});

router.patch("/:id", allowRoles("manager"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Project not found." });
  const project = await Project.findOne({ _id: req.params.id, managerId: req.user._id });
  if (!project) return res.status(404).json({ message: "Project not found." });
  if (req.body.name !== undefined) {
    const name = String(req.body.name).trim();
    if (name.length < 2 || name.length > 120) return res.status(400).json({ message: "Project name must be 2–120 characters." });
    project.name = name;
  }
  if (req.body.description !== undefined) {
    const description = String(req.body.description).trim();
    if (description.length > 2000) return res.status(400).json({ message: "Project description must be 2,000 characters or fewer." });
    project.description = description;
  }
  if (req.body.status !== undefined)
    return res.status(400).json({ message: "Project status is calculated automatically from work and ticket progress." });
  for (const key of ["startDate", "dueDate"]) {
    if (req.body[key] !== undefined) {
      if (req.body[key] && Number.isNaN(Date.parse(req.body[key]))) return res.status(400).json({ message: "Enter a valid project date." });
      project[key] = req.body[key] || null;
    }
  }
  if (project.startDate && project.dueDate && project.startDate > project.dueDate)
    return res.status(400).json({ message: "Project start date cannot be after its due date." });
  await project.save();
  res.json({ project });
});

export default router;