import { Router } from "express";
import mongoose from "mongoose";
import Project from "../models/Project.js";
import User from "../models/User.js";
import WorkItem from "../models/WorkItem.js";
import { requireAuth, allowRoles } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);

async function visibleProject(projectId, user) {
  const project = await Project.findById(projectId);
  if (!project) return null;
  if (user.role === "manager" && String(project.managerId) === String(user._id)) return project;
  if (user.role === "lead" && project.teamLeadIds.some(id => String(id) === String(user._id))) return project;
  if (user.role === "member") {
    const assigned = await WorkItem.exists({ projectId, assigneeId: user._id });
    if (assigned) return project;
  }
  return null;
}

router.get("/", async (req, res) => {
  let filter = req.user.role === "manager" ? { managerId: req.user._id }
    : req.user.role === "lead" ? { teamLeadIds: req.user._id } : {};
  const contactFields = req.user.role === "member" ? "name role" : "name email role";
  let projects = await Project.find(filter).populate("managerId", contactFields).populate("teamLeadIds", contactFields).sort({ updatedAt: -1 });
  if (req.user.role === "member") {
    const ids = await WorkItem.distinct("projectId", { assigneeId: req.user._id });
    projects = await Project.find({ _id: { $in: ids } }).populate("managerId", "name role").populate("teamLeadIds", "name role").sort({ updatedAt: -1 });
  }
  res.json({ projects });
});

router.post("/", allowRoles("manager"), async (req, res) => {
  const name = String(req.body.name || "").trim();
  if (name.length < 2 || name.length > 120 || String(req.body.description || "").length > 2000) return res.status(400).json({ message: "Enter a project name (2–120 characters) and description up to 2,000 characters." });
  const project = await Project.create({
    name, description: String(req.body.description || "").trim(),
    managerId: req.user._id, startDate: req.body.startDate || undefined, dueDate: req.body.dueDate || undefined
  });
  res.status(201).json({ project });
});

router.get("/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Project not found." });
  const project = await visibleProject(req.params.id, req.user);
  if (!project) return res.status(404).json({ message: "Project not found." });
  const [allItems, members] = await Promise.all([
    WorkItem.find({ projectId: project._id }).populate("assigneeId", "name role").populate("assignedBy", "name role").sort({ createdAt: 1 }),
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
  res.json({ project, items, members });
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
  for (const key of ["name", "description", "status", "startDate", "dueDate"]) {
    if (req.body[key] !== undefined) project[key] = req.body[key];
  }
  await project.save();
  res.json({ project });
});

export default router;